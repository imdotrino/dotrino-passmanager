# Notas para App Review — Dotrino Contraseñas / Passwords (iOS)

Texto del campo **Notes** de «App Review Information» en App Store Connect. Todavía no hay vídeo:
el repo no tiene `ReviewRecordingUITests`. La app necesita una bóveda de Dotrino con permiso de
contraseñas; no hay cuenta de demostración en el repo, así que se ofrece a pedido.

```
1. PURPOSE AND AUDIENCE
Dotrino Passwords is a password manager. The passwords live in the user's own Dotrino vault, a free
program on their own computer; the phone reads and edits them there. It is for people who already
use a Dotrino vault. Part of Dotrino, open-source (MIT) apps built around the privacy of the user's
data.

2. HOW TO ACCESS THE MAIN FEATURES
- First launch: "Create a profile" makes a Dotrino profile on the phone (a key pair; no email, no
  password). "Use a profile I already have" adopts one.
- The phone must be linked to a vault that allows it to handle passwords ("How to connect this
  phone"). Without it the app says so and shows nothing else.
- With a vault: the list with "Search by name, site or username"; "+" adds an entry (name, sites,
  username, password, "Generate", two-step code, notes). Tap an entry: "Copy username", "Copy
  password", "Show", "Edit", "Delete". Some actions wait for the user to approve them on another of
  their devices.
- Reviewing needs a running vault with a test account. A demo is available on request.
- The button with two speech bubbles in the top bar opens "Share and feedback": our Discord, report
  a bug, share the app.

3. EXTERNAL SERVICES
- proxy.dotrino.com and proxy2.dotrino.com, our own open-source relays, to reach the user's vault.
  Passwords are end-to-end encrypted: the relays cannot read them.
- profile.dotrino.com, vault.dotrino.com and id.dotrino.com: our own profile pages.
- The user's own vault, on the user's computer.
No third-party analytics, advertising, payment or AI services. No tracking.

4. PAYMENTS
None. No in-app purchases, no subscriptions, no donations, and no links to any. The app only opens
our own profile pages inside it, and they show no payment options inside the app.

5. PERMISSIONS
- Camera: to scan the pairing QR code of the user's vault.
- Face ID: to confirm it is the user before showing or copying a password, if they turn it on.

6. REGIONAL DIFFERENCES
None. Same in every region, in Spanish and English.

7. REGULATED INDUSTRY / THIRD-PARTY MATERIAL
Not applicable. The app ships no content: it shows only what the user saved. All code is our own
(MIT).
```
