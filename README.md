# Vergadering opnemen

Een kleine app voor op je iPhone: je tikt op één grote knop, neemt een vergadering van 2 tot 3 uur op, en de opname gaat daarna vanzelf naar je eigen OneDrive (Microsoft 365). De app bewaart de opname ondertussen stukje voor stukje op je telefoon, zodat er niets verloren gaat als iOS de pagina onderbreekt.

Live: **https://mvanwensem-star.github.io/vergadering-opnemen/**

Er zijn geen trackers, geen analytics, geen externe lettertypen en geen andere partijen dan Microsoft (inloggen en OneDrive). Alles blijft tussen je telefoon en je eigen OneDrive.

## 1. Gebruiken op je iPhone

**Eenmalig installeren**

1. Open de link hierboven in **Safari** (niet in Chrome of een andere app).
2. Tik op **Deel** (vierkantje met pijl) en kies **Zet op beginscherm**. Tik op **Voeg toe**.
3. Open voortaan de app via het icoon op je beginscherm.

**Eenmalig instellen** (het tandwiel rechtsboven)

1. Vul de **client-ID** (en eventueel de tenant) in die je IT-beheerder je geeft, zie hoofdstuk 2.
2. De map in OneDrive staat al goed: `GrokBot workspace Marcel/04 Management & strategie/Notulen/Opnames`. Ontbrekende mappen maakt de app zelf aan.
3. Tik op **Opslaan** en dan op **Inloggen met Microsoft**. Tik daarna op **Test verbinding en map**.

**Een vergadering opnemen**

1. Vul bij *Waar gaat de vergadering over?* het onderwerp in. Dat komt in de bestandsnaam.
2. Tik op de grote ronde knop. De eerste keer vraagt iPhone om toegang tot de microfoon: tik op **Sta toe**.
3. Zie je de timer lopen en de regel *Opgeslagen: ... (laatste x s geleden)* verversen? Dan gaat het goed.
4. Klaar? Tik op de knop en bevestig. De opname wordt dan automatisch geüpload. Je ziet de voortgangsbalk. Pas als Microsoft de upload bevestigt, wist de app de opname van je telefoon.

Het bestand heet bijvoorbeeld `2026-12-14 0930 Aandeelhoudersoverleg Q1.m4a`. Is de opname onderbroken en hervat, dan krijg je meerdere bestanden: `... (deel 1).m4a`, `... (deel 2).m4a`.

**Tips voor lange vergaderingen**

- Houd de app **open en vooraan**. Een iPhone neemt niet door als je naar een andere app gaat of het scherm vergrendelt.
- Leg de telefoon aan de **oplader**. Opnemen en scherm aan kost veel accu.
- Zet **Niet storen** (of een Focus) aan, zodat een melding of telefoontje de opname niet onderbreekt. Zet ook de ringtone op stil.
- Zet in Instellingen > Scherm en helderheid > Automatisch vergrendelen op **Nooit** voor de zekerheid.
- Zorg voor genoeg vrije opslag: reken op ongeveer 45 MB per uur.
- Leg de telefoon dicht bij de sprekers, met de microfoononderkant richting de tafel.
- Doe vooraf een korte proefopname van 10 seconden en tik op **Beluister**.
- Gaat de opname toch stuk, dan zie je een **rode waarschuwing** met een knop **Hervat opname**. Die gaat verder in een nieuw deel van dezelfde vergadering. Wat al was opgeslagen blijft bewaard.
- Sloot de app of herlaadde de pagina tijdens een opname? Bij de volgende keer openen staat er een waarschuwing met de keuze *Verder opnemen* of *Afronden en uploaden*.

**Wat de app niet kan (iOS-beperkingen)**

- iOS stopt een opname vanuit Safari of een app op het beginscherm zodra het **scherm vergrendelt** of je **naar een andere app gaat**. Dat kan een webapp niet voorkomen. De app waarschuwt luid en laat je verder opnemen in een nieuw deel.
- Een **telefoongesprek, Siri of een alarm** onderbreekt de microfoon.
- **Scherm aan houden** (Wake Lock) werkt in Safari vanaf iOS 16.4 en voor apps op het beginscherm betrouwbaar vanaf iOS 18.4. Ondersteunt jouw iPhone dat niet, dan zie je een gele melding en moet je Automatisch vergrendelen op *Nooit* zetten.
- iOS kan opslag van webapps in zeldzame gevallen opruimen. De app vraagt om *blijvende opslag*. In Instellingen > Over deze app zie je of dat gelukt is. Upload dus liefst direct na de vergadering.
- Inloggen verloopt na ongeveer **24 uur** (regel van Microsoft voor webapps). De app vraagt dan opnieuw om in te loggen. Het uploaden van een bestand zelf verloopt niet, ook niet bij 3 uur opname.
- Een opname die uit meerdere delen bestaat, wordt als losse bestanden geüpload. Die losse bestanden kun je los van elkaar afspelen en laten uitschrijven.

## 2. Voor de IT-beheerder: app registreren in Microsoft Entra ID

De app heeft een eigen app-registratie nodig. Er is geen server en geen secret; het is een zuivere browser-app (SPA) met inloggen via PKCE.

1. Ga naar https://entra.microsoft.com > **Identiteit** > **Toepassingen** > **App-registraties** > **Nieuwe registratie**.
2. **Naam:** `Vergadering opnemen`.
3. **Ondersteunde accounttypen:** *Alleen accounts in deze organisatiemap (één tenant)*. (Alternatief: *Accounts in een organisatiemap (meerdere tenants)*; dan mag in de app de tenant op `organizations` blijven staan.)
4. **Omleidings-URI:** kies platform **Toepassing met één pagina (SPA)** en vul exact in: `https://mvanwensem-star.github.io/vergadering-opnemen/` (met slash aan het eind). Klik op **Registreren**.
5. Ga naar **API-machtigingen** > **Een machtiging toevoegen** > **Microsoft Graph** > **Gedelegeerde machtigingen** en voeg toe:
   - `User.Read`
   - `Files.ReadWrite`
   - `offline_access`
6. Klik op **Beheerderstoestemming verlenen voor <organisatie>**. Dit is nodig als gebruikerstoestemming voor apps in jullie tenant is uitgezet. Staat die wel aan, dan mag Marcel zelf toestemming geven bij de eerste keer inloggen. (Alle drie de machtigingen zijn gedelegeerd: de app ziet alleen de OneDrive van de ingelogde gebruiker.)
7. Ga naar **Overzicht** en kopieer de **Toepassings-ID (client-ID)** en de **Map-ID (tenant-ID)**.
8. Geef Marcel die twee waarden. Hij vult ze in de app in bij tandwiel > **Client-ID** en **Tenant**. Is de app voor één tenant geregistreerd, vul dan bij *Tenant* de map-ID in. Anders `organizations`.

Aandachtspunten:

- Maak geen client secret aan en voeg geen andere platformen toe. Een tweede omleidings-URI is niet nodig.
- Staat voorwaardelijke toegang (Conditional Access) aan voor Microsoft Graph of Office 365, dan geldt dat ook voor deze app. Een vereiste van een beheerd apparaat kan inloggen blokkeren.
- Wil je het beperken tot Marcel: zet bij **Bedrijfstoepassingen** > *Vergadering opnemen* > Eigenschappen **Toewijzing vereist** op *Ja* en wijs alleen zijn account toe.
- Het client-ID en de tenant staan niet in deze repository; ze worden alleen lokaal op de telefoon bewaard.

## 3. Techniek (voor wie het wil weten)

- Gewone statische bestanden, geen build. Gehost op GitHub Pages vanaf de root van `main`.
- Opnemen: `MediaRecorder` met een tijdsdeel van 5 s; voorkeur voor `audio/mp4` (.m4a, Safari), anders `audio/webm`. Elk stukje gaat direct naar IndexedDB.
- Uploaden: Microsoft Graph `createUploadSession`, stukken van 5 MiB (16 x 320 KiB), hervatbaar (sessie en offset worden bewaard), automatisch opnieuw proberen met uitstel, en conflictgedrag *rename* zodat niets wordt overschreven.
- Inloggen: `@azure/msal-browser` (redirect-flow), lokaal meegeleverd in `vendor/` (versie 5.31.2, MIT-licentie). Er wordt niets van een CDN geladen.
- Content-Security-Policy: alleen deze site, `login.microsoftonline.com`, `graph.microsoft.com` en `*.sharepoint.com` / `*.svc.ms` (de upload-URL van OneDrive).
- Service worker: de app opent ook zonder internet (alleen de app zelf; uploaden kan dan niet).

### Tests

```
python3 tests/run_tests.py
```

Dit start een lokale webserver onder het subpad `/vergadering-opnemen/`, Chrome met een nepmicrofoon (Playwright) en een nep-Microsoft-Graph (`tests/mock_graph.py`). Het test onder meer: laden en manifest, service worker (ook offline), opnemen met timer, chunks in IndexedDB, stoppen, herstel na herladen, onderbrekingen en hervatten, de upload-logica (Content-Range, 503/429/verbroken verbinding, verlopen sessie, hervatten met bewaarde sessie, bestandsintegriteit via sha256), de volledige opnemen-en-uploaden-flow en dat MSAL echt naar Microsoft doorstuurt met de juiste client-ID, redirect-URI, scopes en PKCE. Alleen een echte Microsoft-login kan zonder client-ID niet worden getest.
