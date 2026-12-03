import { connectFirestoreEmulator, getFirestore } from "firebase/firestore";
import { app, emulators } from "./firebase";

export const firestore = getFirestore(app);
if (emulators) connectFirestoreEmulator(firestore, emulators.host, emulators.firestorePort);
