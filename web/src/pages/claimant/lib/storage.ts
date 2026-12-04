import { connectStorageEmulator, getStorage } from "firebase/storage";
import { emulators } from "../../../lib/firebaseConfig";
import { claimantClient } from "./firebase";

export { ref, uploadBytesResumable } from "firebase/storage";

export const storage = getStorage(claimantClient().app);
if (emulators) connectStorageEmulator(storage, emulators.host, emulators.storagePort);
