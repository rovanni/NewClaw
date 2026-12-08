/**
 * NewClaw DashboardServer — Web Dashboard para o NewClaw
 * Adaptado do IALClaw Dashboard
 *
 * Features:
 * - Chat web
 * - Config editor (model, voice, system prompt)
 * - Real-time logs (SSE)
 * - Skill management
 */

import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import path from 'path';
import fs from 'fs';
import https from 'https';
import { Server } from 'http';
import { AgentController, NewClawConfig } from '../core/AgentController';
import { ProviderFactory } from '../core/ProviderFactory';
import { ModelRegistryService } from '../core/ModelRegistryService';
import { MemoryManager } from '../memory/MemoryManager';
import { MemoryCurator } from '../memory/MemoryCurator';
import { SkillInstaller } from '../skills/SkillInstaller';
import type { SkillLearner } from '../loop/SkillLearner';
import { createLogger } from '../shared/AppLogger';
import { authMiddleware, createAuthRouter, dashboardAuth, initAuthPersistence } from './routes/auth';
import { rateLimitMiddleware, loginRateLimit, csrfOriginCheck, isTrustedOrigin } from './security';
import { createConfigRouter } from './routes/config';
import { createProvidersRouter } from './routes/providers';
import { createModelsRouter } from './routes/models';
import { createSkillsRouter } from './routes/skills';
import { createToolsRouter } from './routes/tools';
import { createStatusRouter, healthHandler } from './routes/status';
import { createChatRouter } from './routes/chat';
import { createTracesRouter, sseStreamHandler } from './routes/traces';
import { createMemoryRouter } from './routes/memory';
import { createConversationsRouter } from './routes/conversations';
import { createSystemRouter } from './routes/system';
import { createAvisosRouter } from './routes/avisos';
import { createMaintenanceRouter } from './routes/maintenance';
import { createValidatorsRouter } from './routes/validators';
import { createIntegrationsRouter } from './routes/integrations';
import { createVozRouter } from './routes/voz';
import { DashboardContext } from './routes/types';
import { isUnsafeExposedBoot } from './hostSafety';
import { planejarEscuta } from './hostSafety';
import { createHostGate } from './hostSafety';

const log = createLogger('Dashboardserver');

export { isUnsafeExposedBoot };

export class DashboardServer {
    private app: express.Express;
    private server?: Server;
    private httpsServer?: https.Server;
    private ctx: DashboardContext;
    private ownsCurator = false;
    // Achado na revisão de segurança independente desta campanha (item C): isUnsafeExposedBoot()
    // em start() só lê o estado CORRETO de dashboardAuth.enabled (incluindo a desativação
    // explícita do operador, persistida no banco — ver auth.ts) depois de initAuthPersistence()
    // rodar, dentro de setMemoryManager(). O entrypoint real (index.ts) já chama os dois na ordem
    // certa, mas nada IMPEDIA um refactor futuro de inverter — este flag torna essa dependência
    // de ordem uma falha alta (log.warn), não um bug silencioso usando um estado incompleto.
    private authPersistenceLoaded = false;

    constructor(config: NewClawConfig) {
        this.ctx = { config };
        this.app = express();
        // Issue 026 nº1: PRIMEIRO middleware, antes de cors/json/auth — perímetro da API inteira.
        // Sem senha, só atende Host loopback (ver hostSafety.ts). Lê o estado a cada requisição.
        this.app.use(createHostGate(() => dashboardAuth.enabled));
        // Campanha de Security (item B): `cors()` sem opções mandava
        // `Access-Control-Allow-Origin: *` pra qualquer origem — o Dashboard não tem consumidor
        // cross-origin legítimo conhecido (é uma UI própria, servida pelo mesmo processo).
        // `isTrustedOrigin()` é a MESMA regra que `csrfOriginCheck` já usa pra decidir "isto é o
        // próprio Dashboard" — fonte única, não duas políticas de origem que hoje coincidem por
        // acaso. Sem `Origin` (requisição não vinda de navegador cross-origin, ex.: curl,
        // navegação same-origin simples) o CORS nem se aplicaria de qualquer forma — permitido.
        this.app.use(cors((req, callback) => {
            const origin = req.headers.origin as string | undefined;
            // Só a mesma origem. O suplemento do PowerPoint, que tinha uma exceção aqui, saiu do núcleo em 04/11/2026: o
            // servidor dele (repositório newclaw-powerpoint) repassa as chamadas, como o harness da voz.
            const allowed = !origin || isTrustedOrigin(origin, req.headers.host as string | undefined);
            callback(null, { origin: allowed });
        }));
        this.app.use(express.json());
        this.app.use(cookieParser());

        this.app.use(authMiddleware);
        // Rate-limit + CSRF (CodeQL js/missing-rate-limiting, js/missing-token-validation — ver
        // src/dashboard/security.ts para o racional completo). Depois de authMiddleware (não
        // precisa proteger rotas 401 de qualquer forma) e antes de qualquer router — cobre tudo,
        // inclusive as páginas estáticas/health. loginRateLimit é mais estrito que o geral e
        // precisa ser registrado ANTES do router de /api/auth pra rodar primeiro nessa rota.
        this.app.use(rateLimitMiddleware);
        this.app.use(csrfOriginCheck);
        this.app.use('/api/auth/login', loginRateLimit);
        // redirect:false prevents 301 /config → /config/ (Express detects public/config/ directory)
        this.app.use(express.static(path.join(__dirname, 'public'), { redirect: false }));

        // Static pages
        this.app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
        this.app.get(['/config', '/config/'], (_req, res) => res.sendFile(path.join(__dirname, 'public', 'config.html')));
        this.app.get('/help', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'help.html')));
        this.app.get('/traces', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'traces.html')));
        this.app.get('/memory', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'memory.html')));
        this.app.get('/memory-graph', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'memory-graph.html')));
        this.app.get('/memory-review', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'memory-review.html')));

        // Health check at root level (not under /api — load balancer / watchdog friendly)
        const ctx = this.ctx;
        this.app.get('/health', healthHandler(ctx));

        // SSE stream at /api/stream
        this.app.get('/api/stream', sseStreamHandler);

        // API routers — all share `this.ctx` by reference so setter updates are visible at request time
        this.app.use('/api/auth', createAuthRouter());
        this.app.use('/api/config', createConfigRouter(ctx));
        this.app.use('/api', createProvidersRouter(ctx));   // handles /api/providers, /api/models/add, /api/ollama/*
        this.app.use('/api/models', createModelsRouter(ctx)); // handles /api/models/catalog
        this.app.use('/api/skills', createSkillsRouter(ctx));
        this.app.use('/api/tools', createToolsRouter());
        this.app.use('/api', createStatusRouter(ctx));       // handles /api/status, /api/restart
        this.app.use('/api/chat', createChatRouter(ctx));
        this.app.use('/api/traces', createTracesRouter());
        this.app.use('/api/memory', createMemoryRouter(ctx));
        this.app.use('/api/conversations', createConversationsRouter(ctx));
        this.app.use('/api/system', createSystemRouter(ctx));
        this.app.use('/api/avisos', createAvisosRouter(ctx));   // ADR-049: avisos agendados que chegam no painel
        this.app.use('/api/maintenance', createMaintenanceRouter(ctx));
        this.app.use('/api/validators', createValidatorsRouter());
        this.app.use('/api/integrations', createIntegrationsRouter(ctx));
        this.app.use('/api/voz', createVozRouter(ctx));   // ADR-039: o dicionário da voz, guardado no banco (vai no backup)
    }

    public setController(controller: AgentController) {
        this.ctx.controller = controller;
        this.ctx.ownerProfileService = controller.getOwnerProfileService();
        this.ctx.avisosDoDono = controller.getAvisosDoDono();
    }

    public setProviderFactory(pf: ProviderFactory) {
        this.ctx.providerFactory = pf;
    }

    public setModelRegistryService(mrs: ModelRegistryService) {
        this.ctx.modelRegistryService = mrs;
    }

    public setSkillLearner(sl: SkillLearner): void {
        this.ctx.skillLearner = sl;
    }

    public setMemoryManager(mm: MemoryManager, curator?: MemoryCurator) {
        this.ctx.memoryManager = mm;
        this.ctx.memoryCurator = curator || new MemoryCurator(mm);
        initAuthPersistence(mm.getDatabase());
        this.authPersistenceLoaded = true;
        this.ctx.embeddingService = mm.getEmbeddingService();
        this.ctx.classificationMemory = mm.getClassificationMemory();
        this.ctx.decisionMemory = mm.getDecisionMemory();
        this.ctx.skillInstaller = new SkillInstaller();

        // Only start auto-curate if curator was not provided (AgentController manages its own lifecycle)
        if (!curator) {
            this.ctx.memoryCurator.startAutoCurate(30 * 60 * 1000);
            this.ownsCurator = true;
        }
    }

    public start(port: number = 3090) {
        if (this.server) return;

        // Bind em 127.0.0.1 por padrão para evitar exposição em interfaces públicas.
        // Para expor em LAN/proxy reverso defina DASHBOARD_HOST=0.0.0.0 (e DASHBOARD_PASSWORD).
        // Com DASHBOARD_TLS_CERT/KEY, quem fica exposto é o HTTPS; o HTTP passa a escutar só em
        // 127.0.0.1 (hostSafety.planejarEscuta).
        const plano = planejarEscuta(process.env, port);
        const host = plano.https?.host ?? plano.http.host;

        if (!this.authPersistenceLoaded) {
            // Falha alta, não silenciosa: sem isto, dashboardAuth.enabled só reflete
            // DASHBOARD_PASSWORD do ambiente — uma desativação explícita do operador, persistida
            // no banco (auth.ts), ainda não teria sido carregada, e a checagem abaixo julgaria
            // com um estado incompleto. O entrypoint real (index.ts) chama setMemoryManager()
            // antes de start(); isto pega qualquer chamador futuro que inverta essa ordem.
            log.warn('start() chamado antes de setMemoryManager() — dashboardAuth.enabled pode não refletir uma desativação persistida pelo operador ainda.');
        }

        // Campanha de Security (item C): isto deixou de ser só um aviso. `.env.example` já
        // documenta esta combinação como "OBRIGATORIAMENTE" exigindo senha — sem enforcement no
        // código, era só uma sugestão que ninguém era impedido de ignorar, deixando a API inteira
        // sem autenticação (authMiddleware: `if (!dashboardAuth.enabled) { next(); return; }`
        // libera TUDO, não só rotas específicas) pra qualquer um que alcance a porta pela rede.
        // Não é uma política nova — é aplicar o contrato que o próprio projeto já promete. Só
        // bloqueia esta combinação específica; DASHBOARD_HOST=127.0.0.1 (padrão) nunca é afetado.
        if (isUnsafeExposedBoot(host, dashboardAuth.enabled)) {
            const msg =
                `Dashboard configurado para ${host}:${port} sem DASHBOARD_PASSWORD — ` +
                `boot interrompido. Definir DASHBOARD_HOST diferente de 127.0.0.1/localhost/::1 ` +
                `expõe TODA a API do NewClaw sem autenticação pra rede (ver .env.example). ` +
                `Defina DASHBOARD_PASSWORD antes de expor além de localhost, ou volte para ` +
                `DASHBOARD_HOST=127.0.0.1.`;
            log.error(msg);
            // Achado na revisão de código: AppLogger grava o audit log de forma assíncrona
            // (fs.WriteStream.write, sem esperar o `drain`) — process.exit(1) logo em seguida
            // pode encerrar o processo antes dessa linha chegar ao disco, deixando só o stderr
            // (se sobrar isso) como registro do motivo real do boot ter parado. console.error é a
            // via mais confiável de stderr chegar ao operador (terminal, ou captura do pm2) nesse
            // instante específico — reforço só deste ponto de saída fatal, não uma correção geral
            // do AppLogger (que afetaria todo `log.error()` seguido de `process.exit`, fora do
            // escopo desta campanha).
            console.error(`[Dashboardserver] ${msg}`);
            process.exit(1);
        }

        // HTTPS configurado pela metade, ou certificado ilegível: falha alta, pelo mesmo motivo da senha acima.
        if (plano.erro) {
            log.error(plano.erro);
            console.error(`[Dashboardserver] ${plano.erro}`);
            process.exit(1);
        }
        let tls: { cert: Buffer; key: Buffer } | undefined;
        if (plano.https) {
            try {
                tls = { cert: fs.readFileSync(plano.https.certFile), key: fs.readFileSync(plano.https.keyFile) };
            } catch (e) {
                const motivo = `Não consegui ler o certificado HTTPS (DASHBOARD_TLS_CERT/DASHBOARD_TLS_KEY): ${(e as Error).message}`;
                log.error(motivo);
                console.error(`[Dashboardserver] ${motivo}`);
                process.exit(1);
            }
        }

        const auth = dashboardAuth.enabled ? ' (auth ON)' : ' (auth OFF — somente localhost)';
        this.server = this.app.listen(plano.http.port, plano.http.host, () => {
            log.info(`NewClaw Dashboard rodando em http://${plano.http.host}:${plano.http.port}${auth}`);
        });
        if (plano.https && tls) {
            const { host: hostHttps, port: portaHttps } = plano.https;
            this.httpsServer = https.createServer(tls, this.app).listen(portaHttps, hostHttps, () => {
                log.info(`NewClaw Dashboard (HTTPS) rodando em https://${hostHttps}:${portaHttps}${auth}`);
            });
        }
    }

    public async stop(): Promise<void> {
        if (this.ownsCurator) {
            this.ctx.memoryCurator?.stopAutoCurate();
            this.ownsCurator = false;
        }

        for (const servidor of [this.server, this.httpsServer]) {
            if (!servidor) continue;
            await new Promise<void>((resolve, reject) => {
                servidor.close((error) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        }

        this.server = undefined;
        this.httpsServer = undefined;
    }
}
