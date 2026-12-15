# Vysoká dostupnost: replikace a přepínání na druhý server

Návod pro ty, kdo úložiště provozují sami a chtějí, aby přežilo pád serveru. Vysvětluje, jak
to funguje, co je k tomu potřeba, a ukazuje běžné způsoby nasazení. Jak přesně HA postavíte, je
na vás — projekt nevnucuje žádný konkrétní nástroj. Replikace blobů, volba leadera, přepnutí
i Helm chart jsou součástí úložiště; Postgres HA zůstává na vás.

## Co tím získáte

- **Živou kopii dat na jiném serveru** — metadata i objekty.
- **Automatické zotavení po pádu** — když primární server vypadne, převezme provoz druhý.
- **Přepnutí kvůli údržbě bez ztráty dat** — aktualizace, restart nebo výměna stroje.

Replikace je **asynchronní**: zápis nečeká, až se změna dostane na druhý server, takže HA
zápisy nezpomaluje. Cena: při nenadálé havárii se mohou ztratit poslední sekundy až minuty
zápisů, které se na kopii nestihly přenést (v odborné řeči je to *RPO*, tedy kolik práce
smíte ztratit).

| Situace | Ztráta dat | Výpadek zápisů |
| --- | --- | --- |
| Plánované přepnutí (*switchover*) — údržba | žádná | jednotky sekund |
| Havárie, automatické převzetí (*failover*) | poslední sekundy až minuty zápisů | do převzetí; záleží na nastavení HA nástroje (detekce pádu + povýšení repliky) |

*Switchover* je řízené předání role zdravým serverem. *Failover* je nouzové převzetí poté, co
původní server přestal odpovídat.

## Jak to funguje

Úložiště má dvě různé části dat a každá se replikuje jinak.

1. **Metadata** (buckety, klíče, verze, politiky, uživatelé) jsou v **Postgresu**. Replikuje je
   sám Postgres (streaming replikace): *primár* přijímá zápisy, *repliky* je průběžně přebírají.
   Kdo je primár, rozhoduje HA nástroj (CloudNativePG, Patroni, spravovaná služba). Aplikace
   potřebuje jediný zapisovatelný endpoint.
2. **Bloby** (obsah objektů) jsou soubory na disku. Replikuje je **aplikace**: každý uzel má
   vlastní adresář, provoz obsluhuje vždy jen jeden uzel (*leader*) a ostatní (*followeři*) si
   chybějící bloby dotahují.

```
            klienti  ->  load balancer / ingress / VIP  (jedna veřejná adresa)
                                    |
                     jen na leadera (/_leader, popisek podu)
                                    |
   +-------------- uzel A ----------+        +-------------- uzel B -----------+
   |  api + s3   (LEADER)           |        |  api + s3   (follower)          |
   |  vlastní adresář s bloby       | <----- |  vlastní adresář s bloby        |
   +--------------+-----------------+  dotáhne  +------------+----------------+
                  |               chybějící bloby            |
                  v               (interní port)             v
          Postgres primár  ===== streaming replikace =====>  Postgres replika
                  ^
                  +-- tabulky s lease a seznamem uzlů: kdo je leader
```

**Kdo je leader.** Určuje to záznam (*lease*, časově omezený pronájem role) v tabulce
`storage_leader` na **primární databázi**. Leader ho obnovuje každou třetinu TTL; když přestane
(pád, odpojení od DB), lease vyprší a převezme ho jiný uzel. Obnovu i převzetí řídí jeden příkaz
v databázi a porovnává se s **hodinami databáze**, takže na hodinách uzlů nezáleží a lease drží
nejvýše jeden uzel. api i s3 téhož uzlu mají stejné `STORAGE_NODE_ID` a lease obnovují společně.

**Self-fencing.** Uzel odpojený od databáze se nemůže dozvědět, že lease vypršel. Proto obnovu
bere za platnou jen do termínu na vlastních monotónních hodinách (začátek obnovy + TTL − rezerva,
rezerva je větší z 2 s a TTL/5, při výchozích 15 s tedy 3 s). Po jeho uplynutí se uzel sám
považuje za followera dřív, než lease skutečně vyprší.

**Proč právě Postgres.** Potřebujeme jediného rozhodčího. Kdyby se uzly o leaderovi dohadovaly
mezi sebou, mohly by se při výpadku sítě shodnout na dvou. Lease ale leží v primární databázi,
a ta je vždy jen jedna (to zaručuje váš HA nástroj), takže i leader může být jen jeden. Leader
nemusí běžet na stejném serveru jako primár Postgresu.

**Fencing zápisů.** Commit, kterým se blob stane odkazovaným (nová verze objektu, část
multipart uploadu), ověří v téže transakci, že lease drží tento uzel a neprobíhá předávání
(*draining*). Uzel, který o ztrátě role ještě neví, tak nemůže zapsat řádek ukazující na blob,
který existuje jen u něj. Odmítnutý zápis smaže čerstvý blob a odpoví **503**; klient ho zopakuje.

**Objevování uzlů.** Žádný seznam peerů se nenastavuje. Každý uzel se průběžně zapisuje do
tabulky `storage_node` (id, interní URL, heartbeat) a ostatní ho tam najdou.

**Přenos blobů.** Bloby se přenášejí **zašifrované** přesně tak, jak leží na disku (zabalený klíč
je v databázi, druhý uzel ho rozbalí se stejným `STORAGE_ENCRYPTION_KEY`). Přenosová cesta
plaintext nikdy nevidí. Obsluhuje je `apps/api` na **samostatném interním portu**
(`REPLICATION_PORT`); požadavky jsou podepsané HMAC se sdíleným `REPLICATION_SECRET`.

**Follower.** Průběžně (výchozí 5 s) stahuje od leadera bloby, které databáze zná a on je nemá, a
navíc každých 300 s a po každém přechodu na followera porovná všechny odkazované bloby se svým
diskem (to zachytí i zpětně datované, např. migrované objekty). Stahuje do dočasného souboru,
ověří velikost a atomicky přejmenuje. Svůj stav (počet chybějících blobů, nejstarší z nich,
poslední reconcile) zapisuje do `storage_node`.

**Doplnění při čtení.** Chybí-li uzlu blob, který databáze zná (typicky hned po failoveru), zeptá
se ostatních živých uzlů, uloží si ho a pokračuje. Nemá ho nikdo, vrací úložiště **503**, nikoli
`NoSuchKey`: bajty se mohou vrátit spolu s uzlem, který je má.

**Úlohy podle role.** Plný běh GC (abort opuštěných multipart uploadů, sirotci) dělá leader.
Follower maže sirotky jen na vlastním disku a do databáze nezapisuje. Migrační worker (MinIO)
běží jen na leaderovi a po ztrátě role úlohu pustí.

Replikace je **vypnutá**, dokud nenastavíte `REPLICATION_ENABLED=true`. Pak se nespouští nic
z výše popsaného a žádný zápis nemá dotaz navíc.

## Požadavky na Postgres HA

Tohle je jádro návodu. Ať zvolíte jakýkoli nástroj, musí splnit:

1. **Jeden zapisovatelný endpoint**, který po přepnutí ukazuje na nový primár (Kubernetes
   service, virtuální IP, DNS záznam, HAProxy/PgBouncer před Patroni, endpoint spravované
   služby). Jeho adresu dáte do `POSTGRES_HOST` (spolu s `POSTGRES_PORT`, `POSTGRES_DB`,
   `POSTGRES_USER`, `POSTGRES_PASSWORD`). Aplikace nezná topologii clusteru.
2. **Asynchronní streaming replikace stačí.** Synchronní je možná (nulová ztráta i při havárii),
   ale každý zápis pak čeká na potvrzení repliky a zpomalí se; aplikace ji nevyžaduje.
3. **Automatický failover potřebuje rozhodčího s kvórem.** Kvórum je většina hlasujících:
   při třech uzlech stačí dva, takže izolovaný uzel pozná, že většinu nemá, a nepřevezme roli. Počítejte
   s minimem **tří hlasujících uzlů** (etcd/Consul se třemi členy, nebo control plane
   Kubernetes se třemi uzly). Při dvou serverech máte jen dvě špatné možnosti: buď
   *split-brain* (oba si myslí, že jsou primár, a každý přijímá jiné zápisy, které pak nejdou
   slít), nebo se failover z opatrnosti nespustí vůbec. Třetí hlasující může být malý
   „svědek“ bez dat.
4. **Fencing starého primáru.** Nástroj musí zaručit, že se původní primár po návratu nevrátí
   jako zapisovatelný (typicky ho přepne na repliku nebo ho odstřelí). Jinak hrozí totéž
   co split-brain.
5. **Replika není záloha.** Smazaný bucket nebo chybná migrace se zreplikuje stejně rychle jako
   cokoli jiného. Zálohy (base backup + archiv WAL, tedy obnova k libovolnému okamžiku, PITR)
   dělejte zvlášť a **nikdy do tohoto úložiště**. Databáze bez blobů je
   k ničemu, a bloby bez `STORAGE_ENCRYPTION_KEY` taky: zálohujte oboje.

## Možnosti Postgres HA

### Kubernetes + CloudNativePG

Operátor, který Postgres cluster provozuje jako Kubernetes zdroj. Zvolte ho, pokud už
Kubernetes máte. `Cluster` s `instances: 2` nebo víc; aplikace se připojí na službu
`<cluster>-rw`, která vždy míří na aktuální primár (`POSTGRES_HOST=<cluster>-rw`). Switchover
provedete `kubectl cnpg promote <cluster> <instance>`. Databázi lze sdílet s dalšími aplikacemi
(CRD `Database`). Doporučují se lokální disky: replikuje Postgres, nikoli úložiště pod ním,
takže replikované blokové úložiště nepotřebujete. Kvórum zajišťuje control plane Kubernetes.

### VM nebo bare metal + Patroni

Zvolte, pokud provozujete servery s systemd nebo docker compose. Patroni řídí Postgres a
ukládá stav do distribuovaného úložiště (**etcd** nebo Consul, minimálně 3 členové — viz
kvórum výše). Jako jednotný endpoint slouží HAProxy (kontroluje roli přes REST API Patroni)
nebo virtuální IP; jeho adresa jde do `POSTGRES_HOST`. Switchover: `patronictl switchover`.

### Spravovaný Postgres

RDS, Cloud SQL, Azure Database a podobné, s vysokou dostupností (Multi-AZ apod.). Zvolte, pokud
nechcete HA databáze řešit sami: kvórum, fencing i failover dělá poskytovatel. Do
`POSTGRES_HOST` jde endpoint od poskytovatele (ten po failoveru přepíše DNS, takže
spojení se po přepnutí musí obnovit). Parametry záloh a okna údržby nastavuje poskytovatel.

### Ruční replika (teplá záloha)

Replika vytvořená `pg_basebackup` a povýšená `pg_ctl promote`. Bez automatického failoveru:
při pádu primáru musí člověk repliku povýšit a přepsat `POSTGRES_HOST`. Hodí se jako levná
„teplá záloha“ pro menší nasazení, kde výpadek na hodinu nevadí. Nedává kvórum ani fencing,
takže si na to dejte pozor: starý primár po návratu nikdy nesmí začít zapisovat.

## Konfigurace

Replikace se zapíná v prostředí (`.env.sample` je kompletní vzor). Standalone image replikaci
odmítne.

| Proměnná | Výchozí | Význam |
| --- | --- | --- |
| `REPLICATION_ENABLED` | `false` | zapne leader election a replikaci blobů |
| `STORAGE_NODE_ID` | — | identita uzlu, 1–63 znaků `a-z 0-9 . -`; v Kubernetes jméno podu |
| `REPLICATION_INTERNAL_URL` | — | adresa, na které ostatní uzly dosáhnou interního portu tohoto uzlu |
| `REPLICATION_SECRET` | — | sdílené tajemství, aspoň 32 znaků; podepisuje interní požadavky |
| `REPLICATION_PORT` | `10420` | port interního endpointu pro přenos blobů |
| `REPLICATION_LEASE_TTL_SECONDS` | `15` | platnost lease (minimum 5); obnova každou třetinu |
| `REPLICATION_PULL_INTERVAL_SECONDS` | `5` | jak často follower hledá nové bloby |
| `REPLICATION_PULL_CONCURRENCY` | `4` | kolik blobů stahuje follower současně |
| `REPLICATION_RECONCILE_INTERVAL_SECONDS` | `300` | plné porovnání databáze s diskem |
| `REPLICATION_HANDOVER_TIMEOUT_SECONDS` | `120` | jak dlouho leader při ukončení čeká na dorovnání followera |
| `REPLICATION_KUBERNETES_LABEL` | `false` | Kubernetes: api označí svůj pod `leader`/`follower` |
| `REPLICATION_KUBERNETES_LABEL_KEY` | `storage/role` | název popisku |
| `POSTGRES_MAX_LIFETIME_SECONDS` | `60` | po jaké době se spojení z poolu zahodí (0 = nikdy) |

Povinné jsou při zapnuté replikaci `STORAGE_NODE_ID`, `REPLICATION_INTERNAL_URL` a
`REPLICATION_SECRET`; bez nich aplikace nenaběhne. `POSTGRES_MAX_LIFETIME_SECONDS` zajišťuje,
že po přepnutí Postgresu nezůstane spojení na degradovaném serveru.

**Stejné na všech uzlech:** `STORAGE_ENCRYPTION_KEY`, `CRYPTOGRAPHIC_PASSWORD`, `JWT_SECRET`,
`REPLICATION_SECRET`, `S3_PUBLIC_URL` a samozřejmě endpoint Postgresu.

> **Pozor:** jiný `STORAGE_ENCRYPTION_KEY` na některém uzlu znamená, že tento uzel nepřečte
> bloby zapsané jinde. Klíč musí být všude identický a musí být zálohovaný.

**Vlastní každému uzlu:** `STORAGE_NODE_ID`, `REPLICATION_INTERNAL_URL` a datový adresář
(`STORAGE_DATA_PATH`, na **lokálním** disku uzlu, nesdílený). api a s3 téhož uzlu mají stejné
`STORAGE_NODE_ID` a datový adresář.

**Interní port** (`REPLICATION_PORT`) musí být dosažitelný mezi uzly, ale **nikdy** ne zveřejněný
(ingress, veřejný load balancer, firewall do internetu). Podpis chrání před neoprávněným čtením,
přesto patří jen do privátní sítě.

**Další pravidla:**

- `S3_PUBLIC_URL` i hostname, na kterém klienti úložiště vidí, jsou na všech uzlech stejné: SigV4
  podepisuje hlavičku `Host`, odlišná adresa by rozbila ověření podpisu. Provoz tedy
  přepínejte load balancerem, ingressem nebo VIP, ne změnou URL.
- **Valkey se nereplikuje.** Slouží jen rate limitu a při výpadku requesty propouští. Každý uzel
  může mít vlastní, i prázdný Valkey.
- Migrace schématu spouští `apps/api` při startu pod zámkem v Postgresu, takže víc instancí může
  startovat naráz.
- **Standalone image HA nepodporuje**, protože má Postgres uvnitř. Použijte oddělené obrazy
  (`api`, `s3`, `web`) a externí Postgres.

## Směrování provozu

Aplikace nabízí na portu api i s3 tři cesty:

| Cesta | Význam |
| --- | --- |
| `/_health` | proces žije (liveness) |
| `/_ready` | **instance je zdravá**: databáze je zapisovatelná a datový adresář také; nezávisí na roli, follower je tedy Ready |
| `/_leader` | 200 jen na leaderovi, na followeru a při předávání (*draining*) 503; tělo `{ "role", "draining" }` |

Rozdíl je záměrný. Kdyby byl Ready jen leader, follower by nikdy nebyl Ready: PodDisruptionBudget
by zablokoval `kubectl drain` a rolling update by nikdy nedoběhl. `/_ready` tedy říká „instance je
v pořádku“, `/_leader` „sem posílat provoz“.

### Kubernetes

Kontejner `api` si nastaví na vlastním podu popisek `storage/role=leader|follower` (volá API
clusteru, proto potřebuje `POD_NAME` a Role s právy `get` a `patch` na pody; chart je vytvoří).
Veřejné Services vybírají pody s `storage/role: leader`, takže ukazují vždy na aktivní uzel.
Popisek se mění okamžitě při změně role a při začátku předávání, při ukončení se vrátí na
`follower`. Kdo je leader, uvidíte:

```bash
kubectl -n storage get pods -L storage/role
```

Chybí-li Role nebo token ServiceAccountu, pody zůstanou bez popisku a Services budou prázdné.

### Mimo Kubernetes

Load balancer kontroluje zdraví na `/_leader` a posílá provoz jen na uzel, který odpoví 200.
Příklad pro HAProxy (S3 na 10411, management API na 10410, uzly `a` a `b`):

```
backend storage_s3
    option httpchk GET /_leader
    http-check expect status 200
    server a 10.0.0.1:10411 check inter 2s fall 2 rise 1
    server b 10.0.0.2:10411 check inter 2s fall 2 rise 1

backend storage_api
    option httpchk GET /_leader
    http-check expect status 200
    server a 10.0.0.1:10410 check inter 2s fall 2 rise 1
    server b 10.0.0.2:10410 check inter 2s fall 2 rise 1
```

Open-source nginx **nemá aktivní health checks** (jen pasivní `max_fails`, které na „follower
odpovídá 503“ nestačí), proto použijte HAProxy, Traefik, Envoy nebo keepalived se skriptem, který
volá `/_leader`. Při předávání a převzetí leadera trvá chvíli, než kontrola uzel přepne; žádosti
mezitím dostávají 503 a klienti je opakují.

## Nasazení úložiště

Postgres (viz výše) je vždy zvlášť. Úložiště samo:

- **Helm chart** `deploy/helm/storage` (StatefulSet po dvou uzlech, headless service pro interní
  port, Role pro popisek, PDB, volitelně CNPG `Cluster` a Valkey). Příklady v
  `deploy/helm/storage/examples/` (`single-node.yaml`, `ha.yaml`, `ha-cnpg.yaml`), podrobnosti
  v `deploy/helm/storage/README.md`. `replicas: 1` je běžná instalace, `replicas: 2` s
  `replication.enabled: true` je HA. Stav: chart zatím **neprošel `helm lint` ani `helm template`
  na skutečném clusteru** a release workflow ho zatím **nepublikuje**; instaluje se z repozitáře.
- **Běžné procesy / systemd.** Dva servery, na každém `apps/api` a `apps/s3` (jednotky
  `deploy/storage-api.service`, `deploy/storage-s3.service`), oba na jeden Postgres endpoint,
  každý s vlastním lokálním datovým adresářem a unikátním `STORAGE_NODE_ID` a
  `REPLICATION_INTERNAL_URL`. Před ně HAProxy s kontrolou `/_leader`. V jednotkách nastavte
  `TimeoutStopSec` větší než `REPLICATION_HANDOVER_TIMEOUT_SECONDS`.

## Plánované přepnutí (údržba)

1. **Ověřte lag repliky Postgresu** — má být blízko nuly (`kubectl cnpg status`,
   `patronictl list`, konzole poskytovatele).
2. **Nejdřív přepněte Postgres** jeho nástrojem (`kubectl cnpg promote`, `patronictl switchover`,
   failover ve spravované službě). Přepnutí je řízené, bez ztráty dat. Aplikace během něj
   vrací 503 (SDK to opakují) a po pár sekundách se připojí k novému primáru.
3. **Pak předání úložiště**, které proběhne při ukončení leadera (SIGTERM):
   leader se označí jako *draining* a odmítá zápisy (retryovatelné 503), followeři dorovnají
   chybějící bloby, lease se přesune na dorovnaného followera a leader skončí. Nestihne-li
   to follower do `REPLICATION_HANDOVER_TIMEOUT_SECONDS`, lease dostane follower, který zaostává
   nejméně, nebo nikdo. Popisek podu se přesune s ním.
4. **Proveďte údržbu** na uvolněném uzlu.
5. **Uzel vraťte do provozu** — vrátí se jako follower a doplní si, co mu chybí. Další uzel
   vypínejte až poté, co se předchozí vrátil (čerstvý follower se musí nejdřív dorovnat).

Kubernetes: `kubectl drain` uzlu s leaderem nebo smazání podu leadera spustí právě toto předání.
Drain followera je bez následků. PodDisruptionBudget (`maxUnavailable: 1`) dovolí najednou vyřadit
jeden pod, nikdy oba. **Rolling update** dvou uzlů znamená jedno až dvě předání (jedno, když
vede `storage-0`; dvě, když vede `storage-1`); zápisy mají pokaždé několik sekund 503.
`terminationGracePeriodSeconds` musí být větší než `REPLICATION_HANDOVER_TIMEOUT_SECONDS`, jinak
kubelet zabije leadera, který ještě čeká (chart to hlídá: timeout + rezerva, výchozí 150 s).

systemd: zastavení jednotky (`systemctl stop storage-api`) spustí totéž; `TimeoutStopSec` musí převyšovat handover
timeout.

## Havárie

Co se stane samo:

- **Pád Postgresu:** HA nástroj povýší repliku a přesměruje endpoint. Aplikace mezitím vrací 503
  místo 500 a spojení na starý server se zahodí (nejpozději po `POSTGRES_MAX_LIFETIME_SECONDS`),
  restart není potřeba. Instance připojená k zdegradovanému primáru přestane být Ready.
- **Pád leadera:** lease vyprší nejpozději za **TTL (výchozí 15 s)** od posledního úspěšného
  obnovení; uzel odpojený od databáze se mezitím sám přestane považovat za leadera (o 3 s dřív).
  Follower lease převezme, sám se označí a load balancer / popisek podu provoz přesměruje. Počítejte
  s desítkami sekund bez zápisů (TTL + interval kontroly load balanceru). Bloby, které
  nový leader ještě nestihl dotáhnout, doplní při čtení z ostatních uzlů.

Co se může ztratit:

- **Posledních pár sekund až minut zápisů**, které nestihly do repliky Postgresu ani
  na druhý uzel (bloby).
- U objektů, jejichž **metadata dorazila, ale blob ne** (zápis byl na starém uzlu, kopie ještě
  nedoběhla), vrací úložiště 503, nikoli `NoSuchKey`. Objekty jsou nedostupné, ne smazané:
  blob se dotáhne, až se starý uzel vrátí.

Co zkontrolovat potom:

- v administraci stránka **Replikace** (`GET /v1/replication`): uzly, kdo je leader, epocha,
  zaostávání a počet chybějících blobů každého uzlu;
- tamtéž kontrola **chybějících blobů** (`POST /v1/replication/missing-blobs`): vypíše objekty,
  jejichž blob chybí na disku uzlu, který odpovídá. Počítá jen s diskem tohoto uzlu a veřejná
  adresa vede na leadera; na followeru ji spusťte přímo proti jeho management API (v Kubernetes
  např. `kubectl port-forward pod/<follower> 10410`). Objekt, který chybí na všech živých
  uzlech, je nedostupný, dokud se nevrátí uzel, který ho měl - nebo ztracený, pokud se nevrátí;
- že Postgres má jednoho primáru a starý se vrátil jako replika (`pg_rewind` / CNPG to dělá
  samo), a že je lag opět blízko nuly;
- že byl zálohován i stav po přepnutí.

**Když se starý uzel vrátí:** jako follower. Lease drží někdo jiný, jeho zápisy by byly
odmítnuty. Po startu udělá plný reconcile a stáhne, co mu chybí. Bloby, na které nic neukazuje
(zápis, který se v databázi nikdy neobjevil), odstraní GC po `GC_BLOB_MIN_AGE_HOURS`.

## Kontrolní seznam před ostrým provozem

- [ ] Postgres má jeden zapisovatelný endpoint a v `POSTGRES_HOST` je jeho adresa, ne adresa
      konkrétního serveru.
- [ ] Automatický failover má kvórum (3 hlasující) a fencing starého primáru.
- [ ] Přepnutí jste si **vyzkoušeli** (switchover, `kubectl drain` leadera i simulovaný pád)
      dřív, než na něm budete záviset.
- [ ] Zálohy databáze (base backup + WAL) běží mimo tento cluster a obnovu jste zkusili.
- [ ] `STORAGE_ENCRYPTION_KEY`, `CRYPTOGRAPHIC_PASSWORD`, `JWT_SECRET` a `REPLICATION_SECRET`
      jsou na všech uzlech stejné a klíč je zálohovaný odděleně od dat.
- [ ] `S3_PUBLIC_URL` a veřejný hostname jsou všude stejné, provoz se přepíná na load balanceru.
- [ ] Load balancer kontroluje `/_leader` (v Kubernetes popisek `storage/role` a Role fungují:
      `kubectl get pods -L storage/role` ukazuje jednoho leadera).
- [ ] Interní port `REPLICATION_PORT` je dostupný mezi uzly a není veřejný.
- [ ] Každý uzel má vlastní lokální datový adresář a unikátní `STORAGE_NODE_ID`.
- [ ] Grace period / `TimeoutStopSec` je delší než `REPLICATION_HANDOVER_TIMEOUT_SECONDS`.
- [ ] Monitoring sleduje lag repliky, stránku Replikace (chybějící bloby) a volné místo na
      datových discích všech uzlů.
- [ ] Nepoužíváte standalone image.
