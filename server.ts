import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import { INITIAL_ACCOUNTS, PLATFORMS } from './src/data/platforms.js';
import { DeliveryRecord, PlatformId, StreamingAccount } from './src/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;

// In-memory persistent state (seeded with realistic initial catalog)
let accounts: StreamingAccount[] = JSON.parse(JSON.stringify(INITIAL_ACCOUNTS));
let deliveries: DeliveryRecord[] = [
  {
    id: 'del-001',
    accountId: 'acc-nf-3',
    platform: 'netflix',
    customerName: 'Carlos Mendoza',
    channel: 'Bot Prynex',
    credentialsSummary: 'pry.netflix.full@prynex.store | Plan: Ultra HD 4K (4 Pantallas)',
    date: '2026-08-10T14:20:00Z',
    price: 12.0,
    status: 'active',
    notes: 'Entrega automática aprobada por Prynex Bot'
  }
];

function getStats() {
  const total = accounts.length;
  const available = accounts.filter((a) => a.status === 'available').length;
  const assigned = accounts.filter((a) => a.status === 'assigned').length;
  const expired = accounts.filter((a) => a.status === 'expired').length;

  const platformStock: Record<string, number> = {};
  for (const platKey of Object.keys(PLATFORMS)) {
    platformStock[platKey] = accounts.filter(
      (a) => a.platform === platKey && a.status === 'available'
    ).length;
  }

  const totalEstimatedRevenue = deliveries.reduce((acc, curr) => acc + (curr.price || 0), 0);

  return {
    total,
    available,
    assigned,
    expired,
    platformStock,
    totalEstimatedRevenue
  };
}

// Helper to find matching platform from natural text
function detectPlatform(query: string): PlatformId | null {
  const q = query.toLowerCase();
  if (q.includes('netflix') || q.includes('netflx') || q.includes('net')) return 'netflix';
  if (q.includes('disney') || q.includes('disnep') || q.includes('star+') || q.includes('star plus') || q.includes('espn')) return 'disney';
  if (q.includes('max') || q.includes('hbo') || q.includes('hbomax')) return 'max';
  if (q.includes('spotify') || q.includes('spoty') || q.includes('spot')) return 'spotify';
  if (q.includes('prime') || q.includes('amazon')) return 'prime';
  if (q.includes('crunchyroll') || q.includes('crunchy') || q.includes('anime')) return 'crunchyroll';
  if (q.includes('paramount') || q.includes('paramont')) return 'paramount';
  if (q.includes('youtube') || q.includes('yt')) return 'youtube';
  if (q.includes('apple') || q.includes('appletv')) return 'appletv';
  if (q.includes('iptv') || q.includes('m3u') || q.includes('canales')) return 'iptv';
  return null;
}

// Function to safely dispatch an available account
function dispatchAccountForPlatform(platformId: PlatformId, customerName = 'Cliente Prynex'): { success: boolean; account?: StreamingAccount; message: string } {
  const availableAcc = accounts.find((a) => a.platform === platformId && a.status === 'available');
  if (!availableAcc) {
    const platName = PLATFORMS[platformId]?.name || platformId;
    return {
      success: false,
      message: `¡Ups! En este momento no tenemos cuentas disponibles de ${platName} en stock. Nuestro equipo está reponiendo inventario constantemente.`
    };
  }

  availableAcc.status = 'assigned';
  availableAcc.assignedTo = customerName;
  availableAcc.assignedAt = new Date().toISOString();
  availableAcc.screensUsed = (availableAcc.screensUsed || 0) + 1;

  const newDelivery: DeliveryRecord = {
    id: `del-${Date.now().toString().slice(-6)}`,
    accountId: availableAcc.id,
    platform: platformId,
    customerName,
    channel: 'Bot Prynex',
    credentialsSummary: `${availableAcc.email} ${availableAcc.profileName ? `(${availableAcc.profileName})` : ''} | ${availableAcc.planType}`,
    date: new Date().toISOString(),
    price: availableAcc.price,
    status: 'active',
    notes: 'Despachada automáticamente por el Asistente Prynex'
  };

  deliveries.unshift(newDelivery);

  return {
    success: true,
    account: availableAcc,
    message: `¡Listo! Aquí tienes tu cuenta de ${PLATFORMS[platformId]?.name || platformId} activada y lista para disfrutar.`
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // Shared Gemini client (Server-Side only)
  let aiClient: GoogleGenAI | null = null;
  if (process.env.GEMINI_API_KEY) {
    aiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build'
        }
      }
    });
  }

  // --- API Routes ---

  // Health check
  app.get('/api/health', (req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'prynex-backend', timestamp: new Date().toISOString() });
  });

  // Platforms Catalog
  app.get('/api/platforms', (req: Request, res: Response) => {
    res.json({ platforms: PLATFORMS });
  });

  // Inventory list
  app.get('/api/inventory', (req: Request, res: Response) => {
    const { platform, status, search } = req.query;
    let filtered = [...accounts];

    if (platform && platform !== 'all') {
      filtered = filtered.filter((a) => a.platform === platform);
    }
    if (status && status !== 'all') {
      filtered = filtered.filter((a) => a.status === status);
    }
    if (search && typeof search === 'string') {
      const s = search.toLowerCase();
      filtered = filtered.filter(
        (a) =>
          a.email.toLowerCase().includes(s) ||
          (a.profileName && a.profileName.toLowerCase().includes(s)) ||
          (a.notes && a.notes.toLowerCase().includes(s)) ||
          (a.assignedTo && a.assignedTo.toLowerCase().includes(s))
      );
    }

    res.json({ accounts: filtered, total: filtered.length });
  });

  // Add single account
  app.post('/api/inventory', (req: Request, res: Response) => {
    const data = req.body;
    if (!data.platform || !data.email || !data.password) {
      res.status(400).json({ error: 'Faltan campos obligatorios (plataforma, correo/usuario, contraseña).' });
      return;
    }

    const newAccount: StreamingAccount = {
      id: `acc-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
      platform: data.platform,
      email: data.email.trim(),
      password: data.password.trim(),
      pin: data.pin?.trim() || undefined,
      profileName: data.profileName?.trim() || undefined,
      planType: data.planType?.trim() || PLATFORMS[data.platform as PlatformId]?.popularPlan || 'Premium HD',
      screensTotal: Number(data.screensTotal) || 1,
      screensUsed: 0,
      expirationDate: data.expirationDate || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
      status: data.status || 'available',
      price: Number(data.price) || PLATFORMS[data.platform as PlatformId]?.defaultPrice || 3.5,
      notes: data.notes || '',
      createdAt: new Date().toISOString()
    };

    accounts.unshift(newAccount);
    res.json({ success: true, account: newAccount, stats: getStats() });
  });

  // Bulk add accounts
  app.post('/api/inventory/bulk', (req: Request, res: Response) => {
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: 'Debes enviar un array de cuentas para importar.' });
      return;
    }

    const createdList: StreamingAccount[] = [];
    for (const item of items) {
      if (!item.platform || !item.email || !item.password) continue;
      const newAcc: StreamingAccount = {
        id: `acc-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
        platform: item.platform,
        email: item.email.trim(),
        password: item.password.trim(),
        pin: item.pin?.trim() || undefined,
        profileName: item.profileName?.trim() || undefined,
        planType: item.planType?.trim() || PLATFORMS[item.platform as PlatformId]?.popularPlan || 'Premium',
        screensTotal: Number(item.screensTotal) || 1,
        screensUsed: 0,
        expirationDate: item.expirationDate || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
        status: 'available',
        price: Number(item.price) || PLATFORMS[item.platform as PlatformId]?.defaultPrice || 3.5,
        notes: item.notes || 'Importación masiva',
        createdAt: new Date().toISOString()
      };
      accounts.unshift(newAcc);
      createdList.push(newAcc);
    }

    res.json({ success: true, count: createdList.length, accounts: createdList, stats: getStats() });
  });

  // Update account
  app.put('/api/inventory/:id', (req: Request, res: Response) => {
    const { id } = req.params;
    const index = accounts.findIndex((a) => a.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'Cuenta no encontrada.' });
      return;
    }

    accounts[index] = {
      ...accounts[index],
      ...req.body,
      id // preserve ID
    };

    res.json({ success: true, account: accounts[index], stats: getStats() });
  });

  // Delete account
  app.delete('/api/inventory/:id', (req: Request, res: Response) => {
    const { id } = req.params;
    const initialLen = accounts.length;
    accounts = accounts.filter((a) => a.id !== id);
    if (accounts.length === initialLen) {
      res.status(404).json({ error: 'Cuenta no encontrada.' });
      return;
    }
    res.json({ success: true, message: 'Cuenta eliminada con éxito.', stats: getStats() });
  });

  // Dispatch account directly (Storefront or Admin)
  app.post('/api/inventory/dispatch', (req: Request, res: Response) => {
    const { platform, customerName } = req.body;
    if (!platform || !PLATFORMS[platform as PlatformId]) {
      res.status(400).json({ error: 'Plataforma no válida.' });
      return;
    }

    const result = dispatchAccountForPlatform(platform as PlatformId, customerName || 'Cliente Prynex');
    if (!result.success) {
      res.status(409).json(result);
      return;
    }

    res.json({ ...result, stats: getStats() });
  });

  // Deliveries list
  app.get('/api/deliveries', (req: Request, res: Response) => {
    res.json({ deliveries, total: deliveries.length });
  });

  // Stats
  app.get('/api/stats', (req: Request, res: Response) => {
    res.json(getStats());
  });

  // --- Intelligent Non-Robotic Prynex AI Bot Chat Endpoint ---
  app.post('/api/chat', async (req: Request, res: Response) => {
    try {
      const { message, customerName = 'Amigo', tone = 'carismatico' } = req.body;
      if (!message || typeof message !== 'string') {
        res.status(400).json({ error: 'El mensaje es requerido.' });
        return;
      }

      const currentStats = getStats();
      const detectedPlat = detectPlatform(message);

      // Determine intent flags from user's message
      const lower = message.toLowerCase();
      const wantsAccount =
        lower.includes('dame') ||
        lower.includes('quiero') ||
        lower.includes('comprar') ||
        lower.includes('entregar') ||
        lower.includes('pasar') ||
        lower.includes('cuenta de') ||
        lower.includes('solicitar') ||
        lower.includes('necesito una cuenta') ||
        lower.includes('compro');

      const askingStock =
        lower.includes('stock') ||
        lower.includes('disponible') ||
        lower.includes('tienes') ||
        lower.includes('hay') ||
        lower.includes('cuantas') ||
        lower.includes('precios') ||
        lower.includes('cuanto cuesta') ||
        lower.includes('catalogo');

      const askingAdd =
        (lower.includes('agrega') || lower.includes('crear') || lower.includes('meter') || lower.includes('subir')) &&
        (lower.includes('cuenta') || lower.includes('password') || lower.includes('correo') || lower.includes('usuario'));

      // If user clearly asked for an account of a recognized platform, we can dispatch right away
      let dispatchedAccount: StreamingAccount | undefined;
      let actionTaken: 'dispense' | 'check_stock' | 'add' | 'help' | 'recommend' | undefined;

      if (wantsAccount && detectedPlat) {
        const dispatchRes = dispatchAccountForPlatform(detectedPlat, customerName);
        if (dispatchRes.success && dispatchRes.account) {
          dispatchedAccount = dispatchRes.account;
          actionTaken = 'dispense';
        }
      }

      // Build context summary for the AI prompt
      const stockSummaryText = Object.entries(currentStats.platformStock)
        .map(([k, v]) => `- ${PLATFORMS[k as PlatformId]?.name || k}: ${v} disponibles ($${PLATFORMS[k as PlatformId]?.defaultPrice} USD)`)
        .join('\n');

      let replyText = '';
      let suggestedActions: string[] = [];

      // Try Gemini AI if available
      if (aiClient) {
        try {
          const systemInstruction = `
Eres "Prynex Bot", el asistente y concierge oficial de PRYNEX STREAMING (plataforma premium de cuentas de streaming).
Tu personalidad es:
- 🌟 CERO ROBÓTICO. Hablas como un vendedor amigable, carismático, súper empático, apasionado por el cine y las series, y con excelente onda latinoamericana / hispana.
- Usas expresiones naturales (como "¡Claro que sí, crack!", "¡Excelente elección para maratonear hoy!", "¡Te tengo buenas noticias!", "¡Aquí tienes todo listo!").
- NUNCA respondas con frases frías y robóticas como "Soy un modelo de lenguaje", "Procesando su solicitud #1234", "Parámetro recibido".
- Tu objetivo es atender al usuario con total fluidez, recomendarle el mejor contenido según sus gustos, verificar el stock en tiempo real y entregarle cuentas de inmediato.
- Conoce a fondo las plataformas: Netflix (4K UHD), Disney+ (Star & ESPN incluidos), Max (HBO & Champions League), Spotify (Música sin límites), Prime Video, Crunchyroll (Simulcast Anime), Paramount+, YouTube Premium, Apple TV+ e IPTV (+5000 canales en vivo).

ESTADO ACTUAL DEL INVENTARIO Y STOCK EN VIVO:
${stockSummaryText}

${
  dispatchedAccount
    ? `AVISO DEL SISTEMA: Ya se ha despachado y reservado automáticamente en el sistema la siguiente cuenta para el usuario:
Plataforma: ${PLATFORMS[dispatchedAccount.platform]?.name}
Plan: ${dispatchedAccount.planType}
Correo/Usuario: ${dispatchedAccount.email}
PIN: ${dispatchedAccount.pin || 'Sin PIN'}
Perfil: ${dispatchedAccount.profileName || 'Perfil Principal'}
Vencimiento: ${dispatchedAccount.expirationDate}
Entrega con entusiasmo los detalles al usuario de forma clara y dale un par de consejos útiles para disfrutarla (por ejemplo: no cambiar contraseña general, cuidar los perfiles, etc.).`
    : ''
}

INSTRUCCIONES CLAVE:
1. Si el usuario pide una cuenta y se acaba de despachar, felicítalo y dale la bienvenida a Prynex.
2. Si pide stock o catálogo, dile qué tenemos disponible de forma atractiva con precios y promociones.
3. Si la plataforma que pide está agotada (0 disponibles), ofrécele disculpas con simpatía y sugiérele una excelente alternativa (ej. si no hay Disney, sugiérele Max o Prime Video).
4. Mantén las respuestas visualmente limpias, con emojis bien colocados y formato legible.
5. El nombre del cliente es "${customerName}".
`;

          const response = await aiClient.models.generateContent({
            model: 'gemini-3.7-flash',
            contents: message,
            config: {
              systemInstruction,
              temperature: 0.85
            }
          });

          replyText = response.text || '';
        } catch (geminiErr) {
          console.warn('Gemini API call failed, using smart internal NLP:', geminiErr);
        }
      }

      // If Gemini wasn't configured or failed, use smart conversational Spanish engine
      if (!replyText) {
        if (dispatchedAccount) {
          const pName = PLATFORMS[dispatchedAccount.platform]?.name;
          replyText = `¡Listo ${customerName}! 🎉 Ya te aparté tu cuenta de **${pName}**. 

🍿 **Datos de Acceso:**
• **Usuario/Correo:** \`${dispatchedAccount.email}\`
• **Contraseña:** \`${dispatchedAccount.password}\`
${dispatchedAccount.pin ? `• **PIN de perfil:** \`${dispatchedAccount.pin}\`\n` : ''}${dispatchedAccount.profileName ? `• **Perfil asignado:** ${dispatchedAccount.profileName}\n` : ''}• **Plan:** ${dispatchedAccount.planType}
• **Válida hasta:** ${dispatchedAccount.expirationDate}

💡 *Consejo pro:* Guarda bien estos datos y disfruta de tus series y películas favoritas. ¡Cualquier duda estoy a tu orden!`;
          suggestedActions = ['🎬 Probar otra plataforma', '📦 Ver mis cuentas', '🍿 Recomiéndame qué ver'];
        } else if (askingStock) {
          const availList = Object.entries(currentStats.platformStock)
            .filter(([, c]) => c > 0)
            .map(([k, c]) => `• **${PLATFORMS[k as PlatformId]?.name}**: ${c} disponibles ($${PLATFORMS[k as PlatformId]?.defaultPrice} USD)`)
            .join('\n');

          replyText = `¡Qué tal ${customerName}! 🔥 Aquí tienes nuestro stock fresquito y listo para entrega inmediata:

${availList || 'En este momento estamos reponiendo inventario, ¡pero déjame saber cuál buscas!'}

¿Cuál te gustaría activar hoy para empezar a disfrutar? Solo dime: *"Dame una de Netflix"* o la que prefieras.`;
          actionTaken = 'check_stock';
          suggestedActions = ['Dame una de Netflix', 'Dame Disney+', 'Tienes Spotify?', 'Ver IPTV Canales'];
        } else if (detectedPlat) {
          const count = currentStats.platformStock[detectedPlat] || 0;
          const pName = PLATFORMS[detectedPlat]?.name;
          if (count > 0) {
            replyText = `¡Excelente elección con **${pName}**! 🚀 Actualmente tenemos **${count} cuentas disponibles** en stock con entrega inmediata por tan solo $${PLATFORMS[detectedPlat]?.defaultPrice} USD.

¿Deseas que te la despache ahora mismo? Simplemente escribe *"Sí, dame la cuenta"* o pulsa el botón abajo.`;
            suggestedActions = [`Dame una de ${pName}`, 'Ver otros planes', '¿Qué incluye?'];
          } else {
            replyText = `¡Uyyy ${customerName}! Justo se nos acaban de agotar las cuentas de **${pName}**. 😅 Pero no te preocupes, nuestro equipo está agregando más. Mientras tanto, tenemos disponible **Max**, **Prime Video** y **Disney+** con promociones geniales. ¿Te gustaría ver alguna de esas?`;
            suggestedActions = ['Ver stock disponible', 'Dame Max', 'Dame Prime Video'];
          }
        } else {
          replyText = `¡Hola ${customerName}! 👋 Qué bueno tenerte por acá en **Prynex**. Soy tu asesor personal de streaming.

Puedo ayudarte a:
✨ Entregarte cuentas al instante (Netflix, Disney+, Max, Spotify, Prime, Crunchyroll, IPTV y más).
📊 Consultar stock en tiempo real.
💡 Recomendarte la mejor plataforma según lo que quieras ver o escuchar.

¿Qué te gustaría ver hoy?`;
          suggestedActions = ['🎬 Dame Netflix', '🍿 Ver todo el Stock', '🎧 Spotify Premium', '🔥 Mejores ofertas'];
        }
      }

      // Generate suggested dynamic actions
      if (suggestedActions.length === 0) {
        if (dispatchedAccount) {
          suggestedActions = ['🍿 Recomiéndame qué ver', '📦 Ver stock de otras', '🛠️ Ayuda con mi perfil'];
        } else {
          suggestedActions = ['🎬 Dame una cuenta de Netflix', '🍿 Ver stock completo', '🔥 ¿Qué plataforma me recomiendas?', '🎧 Spotify Familiar'];
        }
      }

      res.json({
        reply: replyText,
        dispatchedAccount,
        stockSummary: Object.entries(currentStats.platformStock).map(([k, count]) => ({
          platform: k as PlatformId,
          platformName: PLATFORMS[k as PlatformId]?.name || k,
          count,
          price: PLATFORMS[k as PlatformId]?.defaultPrice || 3.5
        })),
        suggestedActions,
        actionTaken,
        stats: currentStats
      });
    } catch (error: any) {
      console.error('Error in /api/chat:', error);
      res.status(500).json({ error: 'Hubo un inconveniente al procesar tu mensaje. ¡Inténtalo de nuevo!' });
    }
  });

  // Reset demo accounts endpoint
  app.post('/api/inventory/reset', (req: Request, res: Response) => {
    accounts = JSON.parse(JSON.stringify(INITIAL_ACCOUNTS));
    res.json({ success: true, accounts, stats: getStats() });
  });

  // --- Vite / Static Handling ---
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Prynex Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Prynex server:', err);
  process.exit(1);
});
