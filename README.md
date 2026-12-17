# Merchant Hub

One window, two sites only:

- **POS**: https://billing.gripstyle.in/ (what staff see)
- **Paytm**: https://dashboard.paytm.com/next/transactions (hidden behind the POS)

No address bar, no tabs, no developer tools. Each site is locked to its own domain.

## How it works

- The Paytm page is loaded underneath the POS and refreshed every N minutes. It is never throttled.
- The same reading logic as your extension finds new payments, opens each one, and reads name, amount, comment and response code.
- Each payment goes **straight to the POS page inside the app** (no internet round trip), and is also uploaded to your server (`gripstyleapi.runasp.net`) exactly as the extension did, so the existing `WaitForPayment` flow keeps working.
- A Windows notification is shown for every payment, as before.
- Paytm login: when Paytm logs out, the top bar turns red. Press **Log in to Paytm**, enter the OTP, and the app hides Paytm again by itself.
- **Settings** (top bar): refresh interval, server verification login (phone + WhatsApp OTP, same as the extension popup), admin PIN, recent payments. Set an admin PIN so staff cannot open Paytm manually.
- The COM-port (ESP32) display and the second-screen customer display in your POS keep working: serial ports are picked automatically and pop-ups from the POS are allowed.

## Listening for payments in the POS page

```js
// Option 1: message events
window.addEventListener('message', (e) => {
  if (e.data?.source !== 'paytm-bridge') return;
  // e.data.type === 'payment' (read from Paytm) or 'result' (server answered)
  // e.data.payment = { invoice, amount, amountText, name, time, ts, ok, code, comment, status, info }
});

// Option 2: API (only exists inside this app)
window.paytmBridge?.onEvent((msg) => { /* same msg */ });
const recent = await window.paytmBridge?.recent();
```

Match `payment.invoice` and `payment.amount` against the open QR and mark it paid.

## Run / build

```
npm install
npm start            # run
npm run dev          # run with developer tools allowed
npm run pack-win     # build dist/MerchantHub-win32-x64/MerchantHub.exe (with icon, on Windows)
```

Data (login session, settings, payment records) is stored in `%APPDATA%\merchant-hub`.
