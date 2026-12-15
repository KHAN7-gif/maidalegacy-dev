// MySQL connection pool. Hostinger's managed MySQL wires credentials into
// the app's environment automatically — check the Node.js app panel for the
// exact variable names it injects and add fallbacks here if they differ.
const mysql = require('mysql2/promise');

const required = ['DEV_DB_HOST','DEV_DB_USER','DEV_DB_PASSWORD','DEV_DB_NAME'];
if (process.env.APP_ENV !== 'development' || required.some(k => !process.env[k]) || !/_dev$/.test(process.env.DEV_DB_NAME || '') || !/_dev$/.test(process.env.DEV_DB_USER || '')) {
  throw new Error('Development database isolation required: configure dedicated DEV_DB_* credentials and _dev database/user.');
}
const pool = mysql.createPool({
  host: process.env.DEV_DB_HOST,
  port: Number(process.env.DEV_DB_PORT || 3306),
  user: process.env.DEV_DB_USER,
  password: process.env.DEV_DB_PASSWORD,
  database: process.env.DEV_DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  decimalNumbers: true, // return DECIMAL columns as JS numbers, not strings
  dateStrings: true, // return DATE/DATETIME as plain "YYYY-MM-DD" strings, not JS Date objects (avoids timezone-shift bugs)
});

module.exports = pool;
