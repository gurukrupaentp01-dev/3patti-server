# 3 Patti 7 - online table server

Small Node.js server for the 3 Patti 7 app. Play chips only, no real money.
It creates private tables with a 5-letter code, deals the cards and decides every result,
so nobody can see other players' cards.

Run locally: `npm install` then `npm start` (port 8080, or the PORT env variable).

Free hosting on Render.com: New > Web Service > pick this repository >
Build command `npm install`, Start command `node server.js`, Instance type Free.
