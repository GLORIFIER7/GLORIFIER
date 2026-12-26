import {createPrivateKey} from 'node:crypto';
// NIST SP 800-131A minimum, matching the GitHub App writer in src/lib/github-app-auth.ts.
export const MIN_APP_RSA_BITS=2048;
/** Parse the GitHub App key and refuse anything but RSA of at least 2048 bits, before it signs. */
export function appSigningKey(pem){
  const key=createPrivateKey(pem);
  if(key.asymmetricKeyType!=='rsa'||!((key.asymmetricKeyDetails?.modulusLength??0)>=MIN_APP_RSA_BITS))throw Error('App signing key must be RSA of at least 2048 bits');
  return key;
}
