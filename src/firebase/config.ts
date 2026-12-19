import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { getFirestore, doc, getDocFromServer } from 'firebase/firestore';
import { getStorage, ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';

const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const storage = getStorage(app);

function inferInvoiceExtension(file: File | Blob): { ext: string; contentType: string } {
  const mime = String(file.type || '').toLowerCase().trim();
  const rawName = file instanceof File && file.name ? file.name.trim() : '';
  const nameExt = rawName.includes('.') ? (rawName.split('.').pop() || '').toLowerCase() : '';

  if (mime === 'application/pdf' || nameExt === 'pdf') {
    return { ext: 'pdf', contentType: 'application/pdf' };
  }
  if (mime === 'image/png' || nameExt === 'png') {
    return { ext: 'png', contentType: 'image/png' };
  }
  if (mime === 'image/webp' || nameExt === 'webp') {
    return { ext: 'webp', contentType: 'image/webp' };
  }
  return { ext: 'jpg', contentType: mime.startsWith('image/') ? mime : 'image/jpeg' };
}

export async function uploadInvoiceImage(
  restaurantId: string,
  poId: string,
  file: File | Blob
): Promise<{ downloadUrl: string; storagePath: string; fileName: string; mimeType: string }> {
  const timestamp = Date.now();
  const { ext, contentType } = inferInvoiceExtension(file);
  const fileName =
    file instanceof File && file.name ? file.name : `${poId}_${timestamp}.${ext}`;
  const storagePath = `restaurants/${restaurantId}/invoices/${poId}_${timestamp}.${ext}`;
  try {
    const storageRef = ref(storage, storagePath);
    const snapshot = await uploadBytes(storageRef, file, {
      contentType,
    });
    const downloadUrl = await getDownloadURL(snapshot.ref);
    return { downloadUrl, storagePath, fileName, mimeType: contentType };
  } catch (err) {
    console.warn('Firebase Storage upload fallback triggered:', err);
    // Avoid exceeding Firestore's 1 MiB document limit with an oversized data URL fallback
    if (file.size > 650 * 1024) {
      return {
        downloadUrl: '',
        storagePath,
        fileName,
        mimeType: contentType,
      };
    }
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        resolve({
          downloadUrl: typeof reader.result === 'string' ? reader.result : '',
          storagePath,
          fileName,
          mimeType: contentType,
        });
      };
      reader.readAsDataURL(file);
    });
  }
}

export async function validateFirebaseConnection(): Promise<{ ok: boolean; message?: string }> {
  try {
    // Testing connection to server
    await getDocFromServer(doc(db, 'test', 'connection'));
    return { ok: true };
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('Firebase client is offline. Please check your network or Firebase configuration.');
      return { ok: false, message: 'Firebase client is offline. Please check your network or configuration.' };
    }
    // Permission denied or missing doc is normal for a test collection, meaning the server responded!
    return { ok: true };
  }
}

export { firebaseConfig };
