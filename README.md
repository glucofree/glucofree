# GlucoFree

## Licenza

Il codice originale di GlucoFree è distribuito con licenza [GNU GPL versione 3](LICENSE), identificativo SPDX `GPL-3.0-only`. Le librerie e i componenti di terze parti conservano i propri avvisi e licenze, incluso [OpenGlucose](third_party/openglucose/LICENSE) sotto MIT. Quando si distribuisce un APK, il sorgente corrispondente alla build va reso disponibile secondo i termini della GPLv3.

La versione principale include il percorso di lettura diretta via Bluetooth per **MicroTech LinX (AiDEX X)** su Android tramite il driver OpenGlucose. Per provarlo, apri **Connessioni**, inserisci il seriale di un sensore con una sessione già avviata, cerca il dispositivo e conferma l’abbinamento. L’app distingue l’abbinamento dalla ricezione della prima lettura. Il seriale resta in memoria per la sessione. La sincronizzazione cloud delle letture è facoltativa.

Il modulo [DirectSensorConnection](lib/direct_sensor_connection.dart) gestisce ricerca, abbinamento, stato e letture attraverso l’interfaccia dei driver CGM. Il percorso LinX è verificato con un driver simulato e deve ancora essere collaudato su sensori e firmware reali. La compatibilità con l’AiDEX originale non è confermata. Dexcom, Libre e Medtronic non hanno un driver di abbinamento completo in questa build.

**Preferenze** salva tema, colori, unità, fascia del grafico e configurazione degli avvisi. Su Android, abilita le notifiche in **Preferenze → Avvisi**. Durante una sessione AiDEX/LinX, l’app può notificare la prima lettura corrente, il superamento delle soglie, la perdita del segnale, la fine della sessione e la disconnessione. La notifica silenziosa mostra il grafico delle ultime tre ore quando c’è una lettura corrente.

Il profilo **Nuovo utente** applica una fascia grafica di 70–180 mg/dL e soglie preimpostate. In entrambi i profili l’avviso urgente a **50 mg/dL o meno** resta attivo con suono e vibrazione. Nel profilo **Utente avanzato** puoi scegliere la sua suoneria e personalizzare gli altri avvisi. Su Android l’avviso urgente usa il volume delle sveglie. **Preferenze → Avvisi → Prova vibrazione notifica** invia una notifica Android di prova, anche in Sandbox. Le letture cloud in differita e quelle Sandbox non generano avvisi di glicemia. Il volume effettivo, i permessi, la vibrazione e Non disturbare dipendono da Android. I profili non sostituiscono la scelta delle soglie concordata con il team diabetologico. Letture Bluetooth, notifiche a schermo bloccato, selezione dei file audio ed erogazione degli avvisi richiedono ancora collaudo su Android fisico. Mantieni il sistema abituale per il monitoraggio e le decisioni terapeutiche.

Il browser mostra l’interfaccia di GlucoFree. La connessione al sensore è disponibile nell’app Android.

All’avvio GlucoFree mostra subito la schermata di ripristino o l’accesso. Lo storico viene scaricato mentre **Andamento** è già visibile. Dopo aver collegato Dexcom o aperto il portale ufficiale di Abbott LibreView, Medtronic CareLink o MicroTech Pancares, vengono mostrati i modelli, il portale e le guide per il servizio scelto. GlucoFree salva la scelta e le preferenze di visualizzazione sul dispositivo. Per Abbott, Medtronic e MicroTech l’accesso avviene nel browser. Usa **Connessioni → Portale del diabetologo → Cambia servizio** per tornare alla scelta oppure **Continua senza account** per le funzioni locali.

Per collegare l’account Dexcom, la build deve includere `--dart-define=CGM_BACKEND_URL=https://dominio-reale` e il backend deve essere configurato per OAuth Dexcom. Sul web usa lo stesso dominio della build. Una sessione confermata permette di saltare la schermata iniziale al successivo avvio. Il collegamento usa le autorizzazioni di lettura. Per caricare letture nel portale del produttore serve una specifica integrazione di scrittura. La [configurazione del cloud privato](server/CLINICAL.md) riguarda una build facoltativa.

Su Android, la **Notifica silenziosa con grafico** mostra l’ultima lettura Dexcom con data e ora e il grafico delle tre ore che la precedono. Apri **Preferenze → Avvisi → Abilita notifiche Android** se serve il permesso. Android pianifica l’aggiornamento in background ogni 15 minuti, con possibili ritardi dovuti a batteria e rete. La notifica indica se mostra dati Sandbox o letture in differita, e si chiude quando l’account viene scollegato o la sessione scade. [JobScheduler Android](https://developer.android.com/reference/android/app/job/JobScheduler)

Con lo storico Dexcom aperto, GlucoFree controlla le nuove letture ogni cinque minuti e appena torni nell’app. **Ultimo controllo Dexcom** indica quando è riuscito l’ultimo download. La data della lettura indica quando è stata registrata dal sensore o dal profilo Sandbox.

## Compilazione e verifica

    flutter pub get
    flutter analyze
    flutter test
    flutter build apk --debug
    flutter build web --release --base-href /traccia-cgm/ --output build/local-preview/traccia-cgm --no-web-resources-cdn

Su questo PC Flutter è in `%LOCALAPPDATA%\CGMDev\flutter\bin`. L’APK locale è `build/glucofree.apk`. L’app principale usa l’identificativo `dev.tracciacgm.cgm_app`. La build **GlucoFree - Test BLE** usa l’identificativo `dev.tracciacgm.cgm_app.diagnostics` e può essere installata sullo stesso dispositivo.

## Redirect URI Dexcom

Il Redirect URI è l’indirizzo del backend che riceve il browser dopo l’accesso e il consenso su Dexcom. In **My Apps → GlucoFree**, salva lo stesso URI che il backend usa per OAuth, incluso protocollo, porta, percorso e assenza di slash finale. [Autenticazione Dexcom](https://developer.dexcom.com/docs/dexcom/authentication)

Per il test Sandbox sul PC, usa `http://localhost:8080/api/cgm/dexcom/callback` se il portale lo accetta. Compila il frontend e avvia il server locale da PowerShell. Il server chiede le credenziali nella sessione e le usa in memoria.

    flutter build web --release --dart-define=CGM_LOCAL_SANDBOX=true --dart-define=CGM_BACKEND_URL=http://localhost:8080 --base-href /traccia-cgm/ --output build/dexcom-sandbox-web --no-web-resources-cdn
    .\server\sandbox-local.ps1

Apri `http://localhost:8080/traccia-cgm/`, seleziona **Dexcom Clarity** e scegli un utente G7 simulato sul portale Sandbox. La modalità locale ascolta solo sul PC e usa dati simulati. Per l’app mobile e l’ambiente di produzione serve un backend HTTPS.

Per un test con utenti reali, configura il backend su un dominio HTTPS raggiungibile dai dispositivi di prova. Ad esempio, se l’origine effettiva è `https://glucofree.example.com`, il Redirect URI da registrare è `https://glucofree.example.com/api/cgm/dexcom/callback`. Imposta la sola origine in `CGM_PUBLIC_ORIGIN` e inoltra tutti i percorsi `/api/cgm/` al backend. Imposta la stessa origine come `CGM_BACKEND_URL` nella build. Completa il flusso con il Sandbox e seleziona **Apply for Upgrade → Individual** sul profilo Dexcom dell’app. Usa `DEXCOM_ENV=eu` per i dati reali quando Dexcom ha abilitato l’accesso europeo. [Istruzioni di hosting](RELEASE.md#configurazione-sandbox) · [Limited Access Dexcom](https://developer.dexcom.com/docs/dexcom/scopes-access#applying-for-limited-access)

## Distribuzione

La versione corrente è un APK per la verifica locale. Prima di distribuirla occorre collaudare la lettura su hardware reale, definire l’uso previsto e verificare conformità, privacy, firma e condizioni di distribuzione. Il trasporto AiDEX/LinX è compilato con [FlutterBluePlus 1.36.8](https://pub.dev/packages/flutter_blue_plus/versions/1.36.8/license), sotto BSD-3-Clause.

I dettagli della precedente integrazione Dexcom cloud sono in [RELEASE.md](RELEASE.md). La richiesta per la futura integrazione diretta G7 è in [DIRECT_BLE.md](DIRECT_BLE.md).

## Sito pubblico e backend

[La guida di pubblicazione](PUBLISH_WEB.md) usa lo stesso repository per la vetrina su GitHub Pages e il servizio Dexcom HTTPS. Per aprire la vetrina in locale esegui `node server/hosted.mjs` con Node.js 24.
