import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import {
  AgentAssistRequest,
  AgentStepRequest,
  AgentStepResponse,
  AgentAssistResponse,
  AGENT_ASSIST_FALLBACK,
  CHAT_FALLBACK,
  CLASSIFY_FALLBACK,
  ChatRequest,
  ChatResponse,
  ClassifyRequest,
  ClassifyResponse,
  KBSearchResponse,
} from './ai.types';

@Injectable()
export class AiAdapterService {
  private readonly logger = new Logger(AiAdapterService.name);
  private readonly http: AxiosInstance;

  constructor(config: ConfigService) {
    const baseURL = config.get<string>('AI_SERVICE_URL', 'http://localhost:8001');
    // Shared secret checked by the AI service on every internal endpoint.
    const token = config.get<string>('AI_SERVICE_TOKEN', '');
    if (!token) {
      this.logger.warn('AI_SERVICE_TOKEN is not set — calls to the AI service are unauthenticated');
    }
    this.http = axios.create({
      baseURL,
      timeout: 30_000,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'X-Internal-Token': token } : {}),
      },
    });
  }

  async classify(req: ClassifyRequest): Promise<ClassifyResponse> {
    try {
      const { data } = await this.http.post<ClassifyResponse>('/classify', req);
      return data;
    } catch (err) {
      this.logger.warn(`AI classify unavailable: ${(err as Error).message}`);
      return CLASSIFY_FALLBACK;
    }
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    try {
      const { data } = await this.http.post<ChatResponse>('/chat', req);
      return data;
    } catch (err) {
      this.logger.warn(`AI chat unavailable: ${(err as Error).message}`);
      return CHAT_FALLBACK;
    }
  }

  async agentAssist(req: AgentAssistRequest): Promise<AgentAssistResponse> {
    try {
      const { data } = await this.http.post<AgentAssistResponse>('/agent-assist', req);
      return data;
    } catch (err) {
      this.logger.warn(`AI agent-assist unavailable: ${(err as Error).message}`);
      return AGENT_ASSIST_FALLBACK;
    }
  }

  /**
   * Relevance-filtered KB search. Throws when the AI service is unreachable so callers can
   * tell "no relevant article" (empty results) apart from "search is down".
   */
  async searchKb(query: string, k = 3): Promise<KBSearchResponse> {
    const { data } = await this.http.post<KBSearchResponse>('/kb/search', { query, k }, { timeout: 10_000 });
    return data;
  }

  /**
   * One reasoning step of the tool-calling agent. Throws when the AI service is down or has
   * no LLM key, so the chat layer can fall back to the classic chat path.
   */
  async agentStep(req: AgentStepRequest): Promise<AgentStepResponse> {
    const { data } = await this.http.post<AgentStepResponse>('/agent/step', req, { timeout: 45_000 });
    return data;
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.http.get('/health', { timeout: 5_000 });
      return true;
    } catch {
      return false;
    }
  }

  /** Fire-and-forget KB re-sync. Called after a KB article is published or updated. */
  async syncKb(): Promise<void> {
    try {
      await this.http.post('/sync-kb', {}, { timeout: 5_000 });
    } catch (err) {
      this.logger.warn(`AI syncKb unavailable: ${(err as Error).message}`);
    }
  }
}
