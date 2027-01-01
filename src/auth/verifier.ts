import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { errors, jwtVerify, type JWTVerifyGetKey } from 'jose';

export type JwtVerifierOptions = {
  /** Who must have issued the token, e.g. http://localhost:8080/realms/payops */
  issuer: string;
  /** This server's canonical URL. Tokens must name it in `aud` (RFC 8707 audience binding). */
  audience: URL;
  /** Public keys of the issuer: createRemoteJWKSet(jwksUri) in production, a local set in tests. */
  jwks: JWTVerifyGetKey;
};

/**
 * Checks access tokens locally against the issuer's public keys: signature, issuer, expiry and
 * audience. No call to the authorization server per request. A token minted for a different
 * API is refused even if Keycloak signed it, which is what stops a token meant for one
 * service being replayed against this one.
 */
export function createJwtVerifier({
  issuer,
  audience,
  jwks,
}: JwtVerifierOptions): OAuthTokenVerifier {
  const aud = audience.href.replace(/\/$/, '');
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer,
          audience: aud,
          clockTolerance: 30,
        });
        if (typeof payload.exp !== 'number')
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token has no expiry');
        const scopes =
          typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [];
        const clientId = String(payload.azp ?? payload.client_id ?? '');
        return {
          token,
          clientId,
          scopes,
          expiresAt: payload.exp,
          resource: new URL(aud),
          extra: { sub: payload.sub ?? clientId, username: payload.preferred_username },
        };
      } catch (err) {
        if (err instanceof OAuthError) throw err;
        // Say what kind of failure it was, never echo the token or key details.
        const reason =
          err instanceof errors.JWTExpired
            ? 'Token has expired'
            : err instanceof errors.JWTClaimValidationFailed
              ? `Token ${err.claim} claim is not valid for this server`
              : 'Token is not valid';
        throw new OAuthError(OAuthErrorCode.InvalidToken, reason);
      }
    },
  };
}

/** The name recorded on refunds: the token's user, or the client for machine tokens. */
export function actorFromAuth(authInfo: AuthInfo | undefined): string {
  const sub = authInfo?.extra?.username ?? authInfo?.extra?.sub;
  return typeof sub === 'string' && sub
    ? `oauth:${sub}`
    : `oauth-client:${authInfo?.clientId || 'unknown'}`;
}
