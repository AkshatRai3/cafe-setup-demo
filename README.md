# cafe-setup-demo

## WhatsApp on Vercel

Set `WHATSAPP_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID` in the Vercel project environment to enable sends. Without either value, the endpoint responds in simulated mode. Optional settings are `WHATSAPP_API_VERSION` (default `v21.0`), `WHATSAPP_TEMPLATE_BILL` (default `bill_review_receipt`), and `WHATSAPP_TEMPLATE_OFFER` (default `comeback_offer`). The templates must be approved in Meta and have body parameters matching the order sent by `api/send-whatsapp.js`.

The endpoint accepts requests from a Firebase-authenticated dashboard owner. `FIREBASE_PROJECT_ID` and `WHATSAPP_ALLOWED_EMAIL` can override the existing project and owner defaults when deploying a different cafe. Send offers only to customers who have opted in to WhatsApp messages.