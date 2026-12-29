// Keep local payment credentials out of tests. Gateway suites supply their own fixtures.
Object.assign(process.env, {
  NODE_ENV:"test",
  RESEND_API_KEY:"",
  WHATSAPP_TOKEN:"",
  SMS_API_KEY:"",
  WEB_PUSH_RELAY_KEY:"",
  ORDER_SHEETS_JSON:"{}",
  MARKETPLACE_FEEDS_JSON: "{}",
  MARKETPLACE_GROWTH_FEEDS_JSON: "{}",
  RAZORPAY_KEY_ID: "",
  RAZORPAY_KEY_SECRET: "",
  RAZORPAY_WEBHOOK_SECRET: "",
  RAZORPAY_PLANS_JSON: "[]",
});
