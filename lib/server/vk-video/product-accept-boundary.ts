// Acceptance-contour rollout identity, NOT a global product capability or
// physical deployment attestation. Production must use its separately
// reviewed rollout issuer; it cannot adopt this TEST/accept proof.
const ACCEPT_ORIGIN='https://accept.lentaro.ru';
const ACCEPT_VK_CALLBACK=ACCEPT_ORIGIN+'/api/social-accounts/vk/callback';
export function isAcceptVkVideoRolloutDeployment(env:Readonly<Record<string,string|undefined>>,
  config:Readonly<{clientId:string;redirectUri:string}>,approvedAppClientId:string):boolean {
  return typeof approvedAppClientId==='string'&&/^[1-9]\d*$/.test(approvedAppClientId)&&
    env.PLANLY_PUBLIC_ORIGIN===ACCEPT_ORIGIN&&env.LENTARO_BILLING_MODE==='TEST'&&
    env.LENTARO_PUBLICATION_MODE==='live'&&env.LENTARO_VK_VIDEO_DELIVERY_ENABLED==='true'&&
    env.VK_CLIENT_ID===approvedAppClientId&&config.clientId===approvedAppClientId&&
    env.VK_REDIRECT_URI===ACCEPT_VK_CALLBACK&&config.redirectUri===ACCEPT_VK_CALLBACK;
}
