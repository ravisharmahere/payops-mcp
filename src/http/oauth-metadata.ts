import { z } from 'zod';

// The fields we rely on from the issuer's discovery document; the rest passes through.
export const OAuthMetadataSchema = z
  .object({
    issuer: z.string().url(),
    authorization_endpoint: z.string().url(),
    token_endpoint: z.string().url(),
    jwks_uri: z.string().url(),
    response_types_supported: z.array(z.string()),
  })
  .passthrough();
