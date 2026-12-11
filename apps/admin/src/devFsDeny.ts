// Setting `server.fs.deny` replaces Vite's defaults, so they are repeated here.
// `dev/.state` holds the local stack's generated secrets and the dev server must
// not serve it.
export const FS_DENY = [
  ".env",
  ".env.*",
  "*.{crt,pem,key,p12,pfx,cer,der}",
  ".npmrc",
  ".yarnrc.yml",
  "**/.git/**",
  "**/dev/.state/**",
];
