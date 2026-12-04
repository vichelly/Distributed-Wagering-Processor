-- Runtime role used by the application. It owns nothing and receives only the
-- privileges granted by the migrations (no UPDATE/DELETE/TRUNCATE on the ledger).
CREATE ROLE wagering_app LOGIN PASSWORD 'wagering_app';
GRANT CONNECT ON DATABASE wagering TO wagering_app;
