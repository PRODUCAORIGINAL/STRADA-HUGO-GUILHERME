// STRADA H&G · leitor automático ("Atualizar o app")
// Supabase Edge Function. Recebe o pedido montado pelo app e devolve o JSON de mudanças.
// A chave da Anthropic fica só no Supabase (Edge Functions > Secrets > ANTHROPIC_API_KEY),
// nunca no site nem no GitHub.
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";

const client = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// Limite de tamanho: o app já corta o material em 30 mil caracteres.
const MAX_PROMPT = 45000;

// CPF fora do app, também aqui.
const semCpf = (t: string) => t.replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "[CPF removido]");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return reply("ok");
  if (req.method !== "POST") return reply({ error: "use POST" }, 405);

  // Só quem está logado e pode editar a logística usa o leitor (evita gasto da chave por quem só tem o link).
  try {
    const sbu = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") || "" } },
      auth: { persistSession: false },
    });
    const { data: pode } = await sbu.rpc("posso_editar");
    if (pode !== true) return reply({ error: "sem permissão para usar o leitor" }, 403);
  } catch {
    return reply({ error: "não foi possível conferir o acesso" }, 401);
  }

  let prompt = "";
  try {
    prompt = String((await req.json()).prompt || "");
  } catch {
    return reply({ error: "pedido inválido" }, 400);
  }
  if (!prompt.trim()) return reply({ error: "pedido vazio" }, 400);
  if (prompt.length > MAX_PROMPT) return reply({ error: "material grande demais" }, 413);

  try {
    const response = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      output_config: { effort: "medium" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      messages: [{ role: "user", content: semCpf(prompt) }],
    });

    if (response.stop_reason === "refusal") return reply({ error: "o assistente recusou este material" }, 422);

    let text = "";
    for (const block of response.content) if (block.type === "text") text += block.text;
    const a = text.indexOf("{"), b = text.lastIndexOf("}");
    if (a < 0 || b <= a) return reply({ error: "resposta sem JSON" }, 502);
    return reply({ json: JSON.parse(text.slice(a, b + 1)), usage: response.usage });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return reply({ error: "chave da Anthropic inválida" }, 500);
    if (err instanceof Anthropic.RateLimitError) return reply({ error: "muitos pedidos, tente em 1 minuto" }, 429);
    if (err instanceof Anthropic.APIError) return reply({ error: "erro no assistente (" + err.status + ")" }, 502);
    return reply({ error: "falha ao ler o material" }, 500);
  }
});
