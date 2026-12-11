# OCI Indonesia Safelife

Render-ready Web Service for the SWC & Safelife inventory dashboard.

The frontend is served locally by `server.mjs`. Both `/api/online` and `/api/offline` read their data directly from Google Sheets (CSV export). Online inventory (stock, expiry batches, risk) comes from the "SWC Online" tab of the online spreadsheet; only SKUs with stock > 0 are included. The spreadsheets must stay viewable by anyone with the link.
