const { z } = require("zod");

const connectSchema = z.object({
  body: z
    .object({
      api_key: z.string().trim().min(10, "Fathom API key looks too short").max(300),
    })
    .strip(),
  query: z.object({}).strip(),
  params: z.object({}).strip(),
});

const emptySchema = z.object({
  body: z.object({}).strip().optional(),
  query: z.object({}).strip(),
  params: z.object({}).strip(),
});

module.exports = { connectSchema, emptySchema };
