# Politica di sicurezza

[English — documento originale](SECURITY.md) | Italiano

Apprezziamo la ricerca responsabile nel campo della sicurezza e prendiamo
seriamente le vulnerabilità che interessano OpenMAIC, il suo Runtime
multiagente e le installazioni self-hosted.

## Versioni supportate

Le correzioni di sicurezza vengono mantenute per il branch attivo `main`
e per l'ultima versione pubblicata. Prima di segnalare un problema, verifica
che sia riproducibile su una versione supportata.

| Versione | Supportata |
| --- | --- |
| `main` | Sì |
| Ultimo rilascio | Sì |
| Rilasci precedenti | No |

## Segnalare una vulnerabilità

**Non** segnalare vulnerabilità di sicurezza tramite issue, pull request o
discussioni pubbliche su GitHub.

Invia le segnalazioni in forma privata tramite **GitHub Private Vulnerability Reporting**:

1. Apri la [scheda Security](https://github.com/THU-MAIC/OpenMAIC/security) del repository.
2. Scegli **Advisories** e fai clic su **Report a vulnerability**.

Includi dettagli sufficienti affinché i maintainer possano riprodurre e
valutare rapidamente il problema:

- Componente, rotta o configurazione interessati e impatto sulla sicurezza.
- Chiare istruzioni passo per passo per la riproduzione o una prova di fattibilità minima (proof of concept).
- Log, tracce HTTP, schermate o riferimenti al codice pertinenti.
- Eventuali idee di risoluzione o patch proposte.

I maintainer mirano a confermare la ricezione delle segnalazioni private
entro **48 ore** e a fornire aggiornamenti continui durante la valutazione
iniziale e la risoluzione.

## Prima dell'invio

- Verifica il problema su `main` o sull'ultimo rilascio; i problemi già risolti in una versione pubblicata vengono chiusi come duplicati.
- Controlla gli [avvisi di sicurezza già pubblicati](https://github.com/THU-MAIC/OpenMAIC/security/advisories). Se hai individuato un aggiramento o una variante di una correzione pubblicata, spiega nello specifico cosa rimane raggiungibile.
- Effettua il test con la configurazione di distribuzione predefinita (`Dockerfile`, `docker-compose.yml` e `.env.example`) quando possibile. Se per riprodurre il problema sono necessarie impostazioni non predefinite o una topologia di rete personalizzata, indica chiaramente tali prerequisiti.

## Modello di sicurezza e presupposti della distribuzione

Le segnalazioni vengono valutate secondo i confini di attendibilità documentati
di OpenMAIC:

- **Codice di accesso condiviso (`ACCESS_CODE`)**: `ACCESS_CODE` è una password condivisa per il sito, non un'autenticazione per singolo utente. Tutti coloro che possiedono il codice condividono l'accesso e la resistenza ai tentativi di indovinarlo dipende dalla scelta di un valore ad alta entropia. Quando `ACCESS_CODE` non è impostato (impostazione predefinita in `.env.example`), `proxy.ts` consente alle richieste di passare senza un controllo di autenticazione aggiuntivo. La convalida degli URL in uscita continua ad essere applicata indipendentemente dal fatto che `ACCESS_CODE` sia impostato o meno (vedi [GHSA-9m7h-vh2h-rc3w](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-9m7h-vh2h-rc3w)).
- **Isolamento del servizio di rendering**: il servizio di rendering esegue HTML non attendibile all'interno di Chromium in modalità headless e si affida all'isolamento predefinito del container: blocco del traffico in uscita (`RENDER_EGRESS_LOCKDOWN=true`, che richiede `CAP_NET_ADMIN`) e una rete Docker interna (`internal: true`). Disabilitare il blocco del traffico in uscita o collocare il servizio di rendering su una rete instradabile è una scelta esplicita di chi gestisce l'installazione; consulta [`render-service/README.md`](render-service/README.md).
- **Intestazioni del proxy (`TRUST_PROXY_HEADERS`)**: le intestazioni di inoltro (`X-Forwarded-For`, `X-Real-IP`) sono considerate attendibili solo quando `TRUST_PROXY_HEADERS=true`. Abilita questa impostazione esclusivamente dietro un reverse proxy fidato che rimuova e sovrascriva le intestazioni di inoltro fornite dai client.
- **Identità del proprietario nella persistenza**: ogni richiesta a `/api/persistence` (documenti, sessioni del Runtime e risorse) è circoscritta al proprietario individuato da `lib/server/identity/`. Per impostazione predefinita, in mancanza di un'altra identità, si utilizza un cookie `anonymous_id` non firmato della durata di 30 giorni, che separa le sessioni dei browser senza autenticare gli utenti. La lettura dei documenti dei corsi e dei contenuti multimediali a cui fa riferimento un corso attivo avviene mediante accesso per capacità associata all'ID; di conseguenza, l'HTML delle slide viene sanificato in scrittura e lettura per rispettare il sottoinsieme di formattazione consentito dal renderer. Le distribuzioni multiutente dovrebbero registrare metodi di autenticazione basati su account (come la verifica di JWT firmati presso un provider di identità) e valutare l'impostazione `anonymousFallback: false`. I metodi di autenticazione devono restituire `invalid` quando la verifica di una credenziale fornita fallisce, affinché il nucleo dell'applicazione rifiuti la richiesta anziché passare a un metodo successivo. Poiché i sottodomini dello stesso dominio registrabile possono impostare cookie, ospita OpenMAIC su un proprio dominio registrabile.
- **Ammissione alle sandbox**: quando `sandbox` è abilitato in `openmaic.yml`, qualsiasi proprietario ammesso, inclusi quelli anonimi o di team condivisi, può avviare sandbox nei limiti di `maxActivePerOwner` e `maxActive`. Le distribuzioni pubbliche anonime dovrebbero combinare `ACCESS_CODE` o l'autenticazione personalizzata con limiti rigorosi per le sandbox, la loro durata e i budget dei provider. Avviare sandbox entro i limiti configurati è un comportamento previsto; accedere alle sandbox, ai file, alle anteprime o ai checkpoint di un altro proprietario costituisce una vulnerabilità.
- **Configurazione di chi gestisce l'installazione e input degli utenti finali**: gli endpoint lato server configurati da chi gestisce l'installazione tramite variabili d'ambiente (come `OLLAMA_BASE_URL` o `RENDER_SERVICE_URL`) costituiscono configurazione attendibile e non passano attraverso il controllo degli URL in uscita. Gli URL forniti dagli utenti finali al momento della richiesta non sono attendibili e devono superare tale controllo.

## Classificazione e valutazione della gravità

- I maintainer riproducono le segnalazioni confermate, individuano i percorsi di codice interessati e determinano la gravità mediante **CVSS v4.0**, in base alla distribuzione predefinita del repository (`Dockerfile`, `docker-compose.yml` e `.env.example`). I fattori aggravanti specifici di una distribuzione sono indicati nella descrizione dell'avviso, anziché aumentare artificialmente il vettore di base.
- Chi ha segnalato e non condivide il punteggio di gravità proposto dovrebbe esporre le proprie osservazioni nel thread dell'avviso prima della pubblicazione; i maintainer risolvono le discussioni ancora aperte sulle metriche prima di pubblicare.
- Le funzionalità documentate esplicitamente come non sicure per le distribuzioni pubbliche (come `ALLOW_LOCAL_NETWORKS=true`), o i problemi che richiedono una violazione dei [presupposti del modello di sicurezza e della distribuzione](#modello-di-sicurezza-e-presupposti-della-distribuzione), vengono valutati secondo la relativa documentazione: il comportamento conforme ai compromessi accettati esplicitamente e documentati viene trattato come una richiesta di rafforzamento della sicurezza, non come una vulnerabilità.

## Divulgazione coordinata

Una volta preparata e pubblicata una correzione, i maintainer pubblicano un
GitHub Security Advisory che descrive la vulnerabilità, le versioni interessate
e le misure correttive, attribuendo il merito a chi l'ha segnalata a meno che
non sia stato richiesto l'anonimato.

- I maintainer richiedono gli identificatori CVE direttamente tramite GitHub al momento della pubblicazione, affinché il record CVE rimanga sincronizzato con l'avviso. Evita di richiedere un CVE duplicato tramite un'altra CNA; se ne esiste già uno, condividilo nel thread dell'avviso affinché possiamo collegarlo.
- Gli avvisi, le note di rilascio e i record CVE vengono pubblicati insieme dopo la distribuzione della versione corretta.
- I collaboratori dovrebbero discutere nel thread eventuali modifiche alla gravità o alla descrizione dell'avviso dopo la pubblicazione, prima di applicarle, affinché le informazioni pubblicate rimangano coerenti.
