# SheetJS Community Edition 0.20.3 (vendored)

- Source: https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs
- SHA-256: 1a0fb062ee9781b13f6687371b202aaefc53b6ce55b530c027e01f9c087b77db
- License: Apache-2.0 (see LICENSE)

Vendored because npm/jsDelivr only carry 0.18.5, which is affected by
CVE-2023-30533 and CVE-2024-22363 when reading crafted files. StasiunAI uses it
only to read legacy `.xls` workbooks and for the explicit "Simpan Sebagai .xlsx"
conversion. It is loaded lazily, never at startup.
