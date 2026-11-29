---
title: ShowMo Proxy
emoji: 📡
colorFrom: cyan
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

# ShowMo Fallback Proxy (Hugging Face Spaces)

> **Note:** Hugging Face now restricts new Docker Spaces to paid/PRO accounts. For a 100% free, no-credit-card alternative (100 GB/month), deploy this repo directly on **Vercel** (`api/proxy.mjs` + `vercel.json`).

Lightweight zero-dependency Node.js CORS streaming proxy for ShowMo.
Designed to offload CORS-blocked CDN streams (such as SonyLIV `akamaized.net`) and raw-IP streams from Render's 5 GB/month free tier.

## Setup (2 minutes)

1. Go to [huggingface.co/new-space](https://huggingface.co/new-space)
2. Name your Space (e.g. `showmo-proxy`), select **Docker** as the SDK, and set visibility to **Public** (or **Private** — note public Spaces are reachable by your browser directly without an HF token).
3. Upload these 3 files from `hf-proxy/` into the Space (`Files` -> `Add file` -> `Upload files`):
   - `README.md`
   - `Dockerfile`
   - `server.js`
4. Wait ~1 minute until the Space status changes to **Running**.
5. Copy your Space's direct app URL:
   `https://<your-hf-username>-<your-space-name>.hf.space`
   (You can open it in a browser and confirm it returns `{"status":"ok","service":"showmo-hf-proxy"}`.)
6. In **Render Dashboard** -> your ShowMo service -> **Environment**, add:
   - Key: `FALLBACK_PROXY_URL`
   - Value: `https://<your-hf-username>-<your-space-name>.hf.space`
   *(Optional)* Add `DISABLE_SERVER_PROXY=true` if you want to strictly guarantee Render never proxies video segments.
