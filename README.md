# CE Hub — TBM Delivery Management System

CE Hub manages deliveries from the moment an order leaves Odoo until it reaches the customer: booking, planning, loading, delivery and reporting back to Odoo.

## Main features

| Area | What it does |
|---|---|
| Orders | Receives delivery orders from Odoo, books them into delivery sessions, handles changes and cancellations |
| Planning | Assigns trucks and teams, optimises the delivery route, estimates service and arrival times |
| Scan Station | Scans serial numbers at loading. Items without a serial number are marked loaded by button. A truck cannot leave until its active orders are fully loaded |
| Driver | Route, arrival, proof of delivery, partial and failed deliveries |
| Monitoring | Live operations, exceptions, Odoo sync history and approvals, reports, staff performance |
| Access control | Each role sees only the tabs it has permission for |

## Tech stack

- **Client:** React 18, Tailwind CSS
- **Server:** Node.js, Express 5, Prisma
- **Database:** PostgreSQL
- **Integrations:** Odoo 17, Google Maps, email (SMTP), Groq or Google Gemini for reading delivery remarks
- **Hosting:** IIS with iisnode and URL Rewrite

## Project structure

```
client/              React web app
server/
  index.js           API entry point and scheduled jobs
  routes/            API endpoints (/api/...)
  services/          Business logic
  prisma/            Database schema and migrations
  uploads/           Delivery photos and evidence (not in Git)
deploy-to-iis.ps1    Build and restart on the server
```

## Local development

**You need:** Node.js 20 or newer, and access to a PostgreSQL database.

1. Create `server/.env` and `client/.env` (see [Settings](#settings)).
2. Start the server:
   ```powershell
   cd server
   npm install
   npx prisma generate
   npx prisma migrate deploy
   npm run dev
   ```
   It runs on `http://localhost:4000`.
3. In a second terminal, start the client:
   ```powershell
   cd client
   npm install
   npm start
   ```
   It runs on `http://localhost:3000`.

> **Database warning:** if several people or servers share one database, use `prisma migrate deploy` only. Never run `prisma migrate dev` or `migrate reset` against it.

## Deployment (IIS)

The server copy is at `C:\inetpub\FYP2026\CE-Hub`. Open PowerShell **as Administrator**:

```powershell
cd C:\inetpub\FYP2026\CE-Hub
git pull origin chienling
.\deploy-to-iis.ps1
```

The script stops the app pool `TBMDeliveryAPI`, installs packages, builds the client, applies database migrations and starts the app pool. Use `-AppPoolName` if yours has another name.

- **The site is down while the script runs.** If the script stops with an error, it stays down until the problem is fixed and the script is run again.
- Back up the database first if the update includes new migrations.
- After deploying, open `/api/health`, then press **Ctrl+F5** on the site.

### Troubleshooting

| Problem | Check |
|---|---|
| API errors | Newest log file in `server\iisnode\` |
| `.env` change has no effect | Restart the app pool |
| Page refresh gives "404" | `client\web.config` must be in the folder IIS serves |
| Map does not load | Browser key and its site restriction, then rebuild |
