import { connectStorageEmulator, getStorage } from "firebase/storage";
import { app, emulators } from "./firebase";

export { ref, uploadBytesResumable } from "firebase/storage";

export const storage = getStorage(app);
if (emulators) connectStorageEmulator(storage, emulators.host, emulators.storagePort);
