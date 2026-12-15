# MAIDA LEGACY DEV — V2

Development only. Never connect to production database or reuse production API credentials.

1. Create a separate MySQL database and dedicated user, both ending in `_dev`, with privileges only on that database. Use a separate hosting app and origin.
2. Set APP_ENV=development and DEV_DB_HOST, DEV_DB_PORT, DEV_DB_USER, DEV_DB_PASSWORD, DEV_DB_NAME, DEV_API_SHARED_KEY using hosting secrets. Use a unique key of at least 32 characters. Configure the frontend development API key to match; it is visible to browser users and is not a substitute for real authentication. Keep the development site access-restricted.
3. Apply server/schema.sql only to the dedicated development database. Use synthetic data. Do not run Firebase migration (disabled).
4. Verify database grants, API isolation, browser storage origin, and application functionality before enabling access. Never deploy this branch to production.

The original source snapshot is commit 7b6335f9f8c8585f9062586b289d8a6de82b527e. Production database backup and runtime testing are not completed by this code change.
