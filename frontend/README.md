# PackBot React frontend

Deploy as a Render Static Site with root directory `frontend`, build command `npm install && npm run build`, and publish directory `dist`. Set `VITE_API_URL` to the public Express API URL ending in `/api`, for example `https://packbot-api.onrender.com/api`. This variable is embedded at build time, so redeploy after changing it.

For local development, copy `.env.example` to `.env` and keep `VITE_API_URL=http://localhost:3000/api`. See the repository-root README for Render setup, CORS, database, and ESP32 HTTPS configuration.
