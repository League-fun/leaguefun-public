// Setting `server.fs.deny` replaces Vite's defaults, so they are repeated here.
// `dev/.state` holds the local stack's generated secrets and the dev server must
// not serve them. `dev-login.json` is the exception: `src/host/devLogin.ts`
// inlines it (as `?raw`) into the dev bundle, so denying it breaks dev login
// and hides nothing.
export const FS_DENY = [
  ".env",
  ".env.*",
  "*.{crt,pem,key,p12,pfx,cer,der}",
  ".npmrc",
  ".yarnrc.yml",
  "**/.git/**",
  "**/dev/.state/!(dev-login.json*)",
  "**/dev/.state/*/**",
];
