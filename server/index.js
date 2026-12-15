require('dotenv').config();
if (process.env.APP_ENV !== 'development' || !process.env.DEV_API_SHARED_KEY || process.env.DEV_API_SHARED_KEY.length < 32 || process.env.DEV_API_SHARED_KEY === process.env.API_SHARED_KEY) {
  throw new Error('Development configuration required: use a separate DEV_API_SHARED_KEY.');
}
const path = require('path');
const express = require('express');
const dataRouter = require('./routes/data');
const { apiKeyAuth, apiRateLimit } = require('./auth');

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const hasDbConfig = !!(process.env.DEV_DB_HOST && process.env.DEV_DB_NAME);
const hasApiKey = !!process.env.DEV_API_SHARED_KEY;

console.log(`[server] starting on port ${PORT}`);
console.log(`[server] DB configured: ${hasDbConfig ? 'yes' : 'no (set DB_* or MYSQL_* env vars)'}`);
console.log(`[server] DEV_API_SHARED_KEY configured: ${hasApiKey ? 'yes' : 'no (set it in .env before using /api)'}`);

// Hostinger's edge/Passenger layer sits in front of the app and sets
// X-Forwarded-For; without this, express-rate-limit can't tell real client
// IPs apart and logs a warning on every request.
app.set('trust proxy', 1);

app.use(express.json({ limit: '2mb' }));
app.use('/display-api', apiRateLimit, require('./display-status.cjs'));
app.use('/api', apiRateLimit, apiKeyAuth, dataRouter);

app.use(express.static(PUBLIC_DIR));
app.get('*', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

app.listen(PORT, () => {
  console.log(`MDE Finance Pro server listening on port ${PORT}`);
});
