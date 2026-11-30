# Cloud privato di GlucoFree

Questa build facoltativa usa il portale privato di GlucoFree. I portali già usati dai centri diabetologici si aprono tramite **Connessioni → Portale del diabetologo** nella build standard.

In una build Android con il backend configurato, **Connessioni → Cloud privato di GlucoFree** abilita il caricamento automatico con la chiave personale assegnata al paziente. Dopo l’attivazione l’app carica le letture disponibili dalla sessione AiDEX/LinX e quelle nuove che riceve mentre è in esecuzione. La sincronizzazione è inizialmente disattivata. In assenza di rete, il telefono conserva la coda nell’archivio protetto di Android e ritenta alla riapertura e periodicamente durante l’esecuzione. La coda conserva al massimo sette giorni di letture e 12.000 misure. Riattivando la sincronizzazione, lo storico ancora disponibile sul telefono viene proposto per il caricamento.

In **Condividi per la visita**, l’utente copia l’indirizzo del portale e il codice di lettura. Il diabetologo apre il portale, inserisce il codice e può consultare le letture di ciascun intervallo di 24 ore negli ultimi 14 giorni. La pagina indica l’ora italiana. L’accesso scade dopo sette giorni. L’utente può revocarlo immediatamente o sostituire il codice creandone uno nuovo. Mettere in pausa il caricamento lascia attivo un codice già condiviso fino alla scadenza o alla revoca. Le chiavi personali di caricamento e i codici di lettura sono distinti. Il codice di lettura è una credenziale al portatore, quindi va consegnato al destinatario tramite un canale appropriato.

## Esecuzione privata

Il servizio richiede Node.js 24 e un volume persistente privato. In sviluppo si può usare la directory locale esclusa dal controllo versione.

```powershell
$env:CGM_CLINICAL_DB = Join-Path (Get-Location).Path 'server/private/clinical.sqlite'
node server/clinical.mjs provision
node server/clinical.mjs serve
```

`provision` crea un profilo separato e restituisce un ID e una chiave. Consegnare la chiave solo all’utente di quel profilo. Il comando è da eseguire in una sessione privata senza registrazione dell’output. Il servizio ascolta sulla sola interfaccia locale alla porta 8082. Il proxy HTTPS inoltra `/api/clinical/` e `/clinica/` a questo servizio e lascia intatti metodo e corpo. L’app usa soltanto l’origine HTTPS impostata quando viene compilata.

```powershell
flutter build apk --debug --dart-define=CGM_CLINICAL_ORIGIN=https://cgm.example.org
node --test server/clinical.test.mjs
flutter test test/clinical_sync_test.dart
```

L’hosting clinico richiede un account di servizio dedicato con accesso limitato al volume. Applicare restrizioni ai log del proxy per escludere credenziali, corpi e risposte sanitarie. Impostare limiti per IP e richieste sul proxy e cifrare il volume persistente e gli eventuali backup. Il servizio conserva le letture per 90 giorni e salva gli hash delle credenziali. `node server/clinical.mjs delete-owner ID` elimina dal database il profilo, le letture e il codice di condivisione. Il trattamento dei backup segue i criteri dell’hosting.

Questa integrazione scrive nel cloud di GlucoFree per i dati AiDEX/LinX. L’integrazione Dexcom G7 e lo scambio automatico con Clarity o cartelle cliniche richiedono percorsi propri. Prima di un pilota con dati reali occorre attivare l’hosting HTTPS, verificare il flusso su hardware reale e definire informativa, base giuridica, gestione degli accessi, cancellazione e responsabilità del trattamento. [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj)

