// Keep local payment credentials out of tests. Gateway suites supply their own fixtures.
Object.assign(process.env, {
  MARKETPLACE_FEEDS_JSON: "{}",
  MARKETPLACE_GROWTH_FEEDS_JSON: "{}",
  RAZORPAY_KEY_ID: "",
  RAZORPAY_KEY_SECRET: "",
  RAZORPAY_WEBHOOK_SECRET: "",
  RAZORPAY_PLANS_JSON: "[]",
});
