/// <reference types="vite/client" />

declare const __APP_BUILD_NUMBER__: string;
interface ImportMetaEnv {
  readonly VITE_FIREBASE_PROJECT?: string;
  readonly VITE_USE_EMULATORS?: string;
  readonly VITE_RECAPTCHA_SITE_KEY?: string;
  readonly VITE_APPCHECK_DEBUG?: string;
  readonly VITE_EMU_HOST?: string;
  readonly VITE_EMU_AUTH_PORT?: string;
  readonly VITE_EMU_FIRESTORE_PORT?: string;
  readonly VITE_EMU_FUNCTIONS_PORT?: string;
  readonly VITE_EMU_STORAGE_PORT?: string;
}
