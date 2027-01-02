# Manutenzione di OpenMAIC

[English — documento originale](MAINTAINING.md) | Italiano

Come i maintainer gestiscono il sistema di tracciamento delle issue. Le regole
destinate ai collaboratori si trovano in [CONTRIBUTING-it.md](CONTRIBUTING-it.md).

## Ciclo di vita delle issue

Le issue sono destinate ai bug. Le idee per funzionalità vanno in [Discussions → Ideas](https://github.com/THU-MAIC/OpenMAIC/discussions/categories/ideas)
e le domande sull'utilizzo in [Discussions → Q&A](https://github.com/THU-MAIC/OpenMAIC/discussions/categories/q-a);
un'idea accettata diventa una issue.

Ogni issue aperta si trova in un unico stato, determinato dalla persona
assegnata, dall'etichetta di stato e dal fatto che sia aperta:

| Stato | Come si presenta | Chi la fa avanzare |
| --- | --- | --- |
| **In attesa di classificazione** | Nessuna persona assegnata, nessuna etichetta `status:needs-info`, `status:blocked` o `help wanted`, nessuna PR aperta collegata | Un maintainer, durante la revisione settimanale. Di norma il bot di classificazione tramite IA ha già commentato e aggiunto etichette di tipo e area |
| **Accettata** | Assegnata a un maintainer oppure con etichetta `help wanted` (aperta a collaboratori esterni) | La persona assegnata o un collaboratore che la prende in carico |
| **Richiede informazioni** | `status:needs-info` e una domanda in un commento | Chi ha segnalato. Una risposta rimuove l'etichetta (ritorno allo stato in attesa di classificazione); nessuna risposta entro 14 giorni comporta la chiusura come non pianificata |
| **In attesa dei maintainer** | `status:blocked` (decisione progettuale non presa, in attesa di una RFC) | I maintainer |
| **In corso** | Una persona assegnata o una PR aperta collegata. Non esiste un'etichetta «in corso» | L'autore della PR |
| **Completata** | Chiusa da una PR integrata (`Closes #N`) oppure al momento del rilascio, per il lavoro integrato in un branch di integrazione | — |

«Non è una issue» è un esito della classificazione, non uno stato: chiudi i
duplicati (etichetta `duplicate`, collega l'originale) e i lavori che non
verranno effettuati (`wontfix`, chiusi come non pianificati); sposta le idee per
funzionalità in Discussions → Ideas e le domande sull'utilizzo in
Discussions → Q&A («Convert to discussion» nella barra laterale della issue).

La classificazione ha soltanto quattro esiti: **accettare** (assegnare
oppure `help wanted`), **richiedere informazioni**, **bloccare** oppure
**non è una issue**.

## Revisione settimanale

Il [Maintainer Sweep Digest](.github/workflows/maintainer-digest.yml) aggiorna
ogni lunedì un'unica issue intitolata «Maintainer sweep» con gli elenchi
sottostanti. Esaminali in ordine:

1. **Issue in attesa di classificazione**, a partire dalle più vecchie: attribuisci a ciascuna uno dei quattro esiti. [Cerca](https://github.com/THU-MAIC/OpenMAIC/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+-linked%3Apr+-label%3A%22status%3Aneeds-info%22+-label%3A%22status%3Ablocked%22+-label%3A%22help+wanted%22+sort%3Acreated-asc)
2. **Bloccate** (`status:blocked`): la decisione è stata presa? In tal caso, accetta o chiudi. [Cerca](https://github.com/THU-MAIC/OpenMAIC/issues?q=is%3Aissue+is%3Aopen+label%3A%22status%3Ablocked%22+sort%3Acreated-asc)
3. **Issue con richiesta di informazioni che hanno ricevuto risposta**: il bot rimuove l'etichetta, quindi ricompaiono come in attesa di classificazione; il riepilogo elenca anche quelle che hanno ancora l'etichetta. [Cerca](https://github.com/THU-MAIC/OpenMAIC/issues?q=is%3Aissue+is%3Aopen+label%3A%22status%3Aneeds-info%22+sort%3Aupdated-desc)
4. **Pull request pronte per la revisione**: non in bozza, senza conflitti, CI con esito positivo, tutti i thread di revisione Codex risolti e nessuna revisione di un maintainer dall'ultimo push. [Cerca](https://github.com/THU-MAIC/OpenMAIC/pulls?q=is%3Apr+is%3Aopen+draft%3Afalse+status%3Asuccess+sort%3Aupdated-asc)
5. **PR relative ai provider in attesa di una decisione** (`area:providers`, provenienti da collaboratori, non ancora esaminate da un maintainer): accetta o rifiuta entro 7 giorni dall'apertura, prima della revisione del codice. Accetta solo in presenza di una chiamata reale al provider e di un responsabile della manutenzione dell'integrazione esplicitamente indicato. [Cerca](https://github.com/THU-MAIC/OpenMAIC/pulls?q=is%3Apr+is%3Aopen+draft%3Afalse+label%3Aarea%3Aproviders+sort%3Acreated-asc)

Altre viste utili: [assegnate, con aggiornamento meno recente](https://github.com/THU-MAIC/OpenMAIC/issues?q=is%3Aissue+is%3Aopen+-no%3Aassignee+sort%3Aupdated-asc)
e [help wanted, con aggiornamento meno recente](https://github.com/THU-MAIC/OpenMAIC/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22+sort%3Aupdated-asc).

## Bot

| Workflow | Quando | Cosa fa | Impostazione di attivazione |
| --- | --- | --- | --- |
| [Issue Triage](.github/workflows/issue-triage.yml) | Nuova issue | Commenta con una valutazione, aggiunge etichette di tipo/area e, se manca un dettaglio, `status:needs-info`. Le richieste di funzionalità vengono indirizzate a Discussions → Ideas, le domande a Q&A | `ISSUE_TRIAGE_MODE` (vedi [.github/triage/README.md](.github/triage/README.md)) |
| [Issue Lifecycle Reminders](.github/workflows/issue-reminders.yml) | Ogni giorno | Applica le regole seguenti sulle richieste di informazioni e sull'inattività | `ISSUE_REMINDERS_MODE=apply` |
| [Maintainer Sweep Digest](.github/workflows/maintainer-digest.yml) | Il lunedì | Aggiorna la issue «Maintainer sweep» | `MAINTAINER_DIGEST_MODE=apply` |
| [Stuck PR Reminders](.github/workflows/pr-reminders.yml) | Ogni giorno | Conflitti, approvazione dei workflow in attesa, CI con esito negativo, thread Codex irrisolti; chiude le PR che rimangono non pronte (vedi sotto) | `PR_REMINDERS_MODE=apply` |

Ogni impostazione di attivazione è una variabile del repository. Senza di
essa, le esecuzioni pianificate sono simulazioni che scrivono soltanto il
riepilogo del job; quelle manuali sono simulazioni a meno che non si
deselezioni `dry_run`. I promemoria effettuano al massimo 20 scritture per
esecuzione.

Regole del ciclo di vita delle issue:

- **Richiede informazioni, l'autore ha risposto**: l'autore della issue ha commentato dopo l'aggiunta di `status:needs-info`. L'etichetta viene rimossa e non cambia altro.
- **Richiede informazioni, nessuna risposta**: trascorsi 14 giorni dall'aggiunta dell'etichetta (o dalla riapertura della issue) senza commenti dell'autore, il bot commenta che la issue può essere riaperta una volta aggiunte le informazioni e la chiude come non pianificata.
- **Assegnata, inattiva**: nessuna attività per 14 giorni. Un commento chiede alle persone assegnate se è ancora pianificata; in caso contrario, rimuovi l'assegnazione e contrassegnala con `help wanted`, oppure chiudila. Con altri 7 giorni di inattività dopo il commento, il bot chiude la issue come non pianificata; può essere riaperta. Il bot non rimuove mai le assegnazioni. L'attività dopo il promemoria fa iniziare un nuovo periodo: un altro promemoria arriva soltanto dopo altri 14 giorni senza attività.
- **Help wanted, inattiva**: non assegnata, con etichetta `help wanted`, nessuna attività per 90 giorni. Il bot commenta suggerendo Discussions → Ideas e la chiude come non pianificata.

Per «attività» si intende la più recente tra: l'apertura o la riapertura della
issue, un commento di una persona (i commenti dei bot non contano mai),
una modifica delle etichette o delle assegnazioni e un aggiornamento di una
PR collegata.

Sono esenti da chiusure e promemoria (ma non dalla rimozione dell'etichetta
per la richiesta di informazioni): `status:blocked`, `type:epic`, `type:rfc`,
`priority:P0`, `priority:P1`, le issue fissate in alto e le issue con
una PR aperta collegata. Le pull request che chiudono una issue, quelle
collegate nella barra laterale Development e quelle dello stesso repository
che menzionano la issue sono tutte considerate collegate.

Regole delle pull request (PR aperte, non in bozza, con autori umani):

- **Promemoria**: dopo un giorno di blocco, un commento per ogni motivo, aggiornato sul posto: conflitti di merge con il branch di base (la CI non può essere eseguita), esecuzioni di workflow in attesa dell'approvazione dei maintainer, esito negativo della CI sull'ultimo commit o thread di revisione Codex irrisolti.
- **Chiusura**: conflitti, CI con esito negativo e thread Codex irrisolti indicano che la PR non è pronta per la revisione. Se per 7 giorni dopo il promemoria l'autore non effettua push, commenti, revisioni o risposte ai thread, il bot chiude la PR con un commento che elenca i motivi; può essere riaperta una volta risolti. L'attesa dell'approvazione del workflow non comporta mai la chiusura di una PR.
- Convertire una PR in bozza sospende i promemoria e la chiusura. Le PR con etichetta `status:blocked` non vengono mai chiuse.

## Rilasci

Nell'ambito della checklist di rilascio, **chiudi le issue risolte in questo
rilascio**. Il lavoro integrato in `main` con `Closes #N` chiude automaticamente
le issue; il lavoro integrato in un branch di integrazione o di rilascio non
lo fa. Per ciascuna di queste PR incluse nel rilascio, chiudi le issue
collegate come completate con un commento che indica la versione, ad esempio:

```sh
gh pr list --repo THU-MAIC/OpenMAIC --state merged --base <branch> --limit 200 \
  --json number,title,closingIssuesReferences
```

## Etichette

L'elenco completo con le descrizioni si trova in [.github/labels.md](.github/labels.md). In breve:

- **Tipo**: `bug`, `enhancement`, `documentation`, `question`, `type:rfc`, `type:epic`
- **Stato**: `status:needs-info`, `status:blocked` (nient'altro: una persona assegnata o una PR collegata indica già «in corso»)
- **Collaboratori**: `help wanted`, `good first issue`
- **Area**: `area:generation`, `area:playback`, `area:editor`, `area:providers`, `area:import-export`, `area:storage`, `area:infra`
- **Priorità**: `priority:P0`, `priority:P1` (nessuna etichetta indica priorità normale)
- **Risoluzione**: `duplicate`, `wontfix`
- **Automazione**: `flaky-report`

Dismesse: `invalid`, `status:ready`, `status:in-progress`, `status:icebox`, `type:task`, `type:question`, `priority:P2`.
