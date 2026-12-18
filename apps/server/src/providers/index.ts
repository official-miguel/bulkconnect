import { config } from '../config.js';
import { MobivasProvider } from './mobivas.js';

export const provider = new MobivasProvider({
  baseUrl: config.MOBIVAS_BASE_URL,
  apiKey: config.MOBIVAS_API_KEY,
  clientId: config.MOBIVAS_CLIENT_ID,
});
