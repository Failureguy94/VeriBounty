# VeriBounty Backend

Node.js + Express + TypeScript backend with MongoDB Atlas (Mongoose) and Zod validation.

## Setup

1. Copy `.env.example` to `.env` and fill `MONGODB_URI`.
2. Install dependencies:
   `npm install`
3. Run in development:
   `npm run dev`

## Endpoints

- `POST /claims` - save a claim's text (must match the bounty address)
- `GET /claims`, `GET /claims/:bountyPDA`
- `POST /evidence` - copy a verdict's evidence from the chain
- `GET /evidence`, `GET /evidence/:bountyPDA`
- `POST /audit/:bountyPDA` - run the AI check once voting is over, then settle votes
- `GET /audit/:bountyPDA` - the AI's reasoning, or `null`

## Health

- `GET /health`
