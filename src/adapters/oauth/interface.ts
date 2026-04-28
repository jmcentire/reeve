// OAuth provider interface. Each vendor (Google, Intuit, etc.) implements
// this. Domain code never imports vendor-specific OAuth logic — only the
// adapter does.

export interface TokenSet {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: Date | null;
  readonly scope: string;
  readonly tokenType: string;
  readonly idToken: string | null;
  readonly extra: Record<string, string>; // vendor-specific extras (e.g., Intuit realmId)
}

export interface BuildAuthUrlArgs {
  readonly state: string;
  readonly redirectUri: string;
}

export interface ExchangeCodeArgs {
  readonly code: string;
  readonly redirectUri: string;
  readonly callbackParams?: Record<string, string>; // additional callback query params (e.g., realmId for Intuit)
}

export interface OauthProvider {
  readonly vendor: string;
  buildAuthUrl(args: BuildAuthUrlArgs): string;
  exchangeCodeForTokens(args: ExchangeCodeArgs): Promise<TokenSet>;
  refreshAccessToken(refreshToken: string): Promise<TokenSet>;
}
