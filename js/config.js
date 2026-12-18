// Firebase web config is public client configuration, not a secret.
// LiveKit API secret must NEVER go here. It lives only in the Worker secret.
window.TALKBRIDGE_CONFIG = {
  firebase: {
    apiKey: "AIzaSyAFZYVfHHY4VmPHfUa400XctXlfLF1mR4g",
    authDomain: "talkbridge-beta.firebaseapp.com",
    projectId: "talkbridge-beta",
    storageBucket: "talkbridge-beta.firebasestorage.app",
    messagingSenderId: "488330469548",
    appId: "1:488330469548:web:c966e1ca5672787f657f09"
  },
  livekit: {
    url: "wss://talkbridge-dnq02k7p.livekit.cloud",
    tokenEndpoint: "https://talkbridge-token.hamzachg740.workers.dev/token"
  },
  beta: {
    requireInviteCode: true
  }
};
