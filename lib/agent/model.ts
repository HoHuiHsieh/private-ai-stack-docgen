import { ChatOpenAI } from "@langchain/openai";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOllama } from "@langchain/ollama";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { getModel, type ResolvedModel } from "../models/config";

/**
 * Builds a LangChain chat model for a models.json tier. The tier is chosen by the
 * caller (default "fast", the local model); the provider and model id come from
 * models.json, never from this file.
 *
 *   openai / openai-compatible -> ChatOpenAI (configuration.baseURL + apiKey)
 *   anthropic                  -> ChatAnthropic (anthropicApiUrl + apiKey)
 *   ollama                     -> ChatOllama (baseUrl)
 */
export function buildModel(tier = "fast"): BaseChatModel {
  const m: ResolvedModel = getModel("llm", tier);
  const temperature = 0.2;
  switch (m.type) {
    case "openai":
    case "openai-compatible":
      return new ChatOpenAI({ model: m.model, temperature, configuration: { baseURL: m.baseUrl }, apiKey: m.apiKey });
    case "anthropic":
      return new ChatAnthropic({ model: m.model, temperature, anthropicApiUrl: m.baseUrl, apiKey: m.apiKey });
    case "ollama":
      return new ChatOllama({ model: m.model, temperature, baseUrl: m.baseUrl });
    default:
      throw new Error(`Unsupported model source type: ${m.type}`);
  }
}
