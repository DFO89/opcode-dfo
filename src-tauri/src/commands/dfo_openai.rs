//! DFO fork (12.31.26): the OpenAI-compatible plug, for plain chat models
//! (Ollama, LM Studio, llama-server). No file or shell tools: these models
//! can only talk, so they are safe by design.

#![allow(dead_code)]

use super::dfo_engines::{EngineEntry, HTTP_TIMEOUT};
use serde_json::Value;

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())
}

fn with_key(req: reqwest::RequestBuilder, e: &EngineEntry) -> reqwest::RequestBuilder {
    match e.api_key.as_deref().filter(|k| !k.is_empty()) {
        Some(k) => req.bearer_auth(k),
        None => req,
    }
}

/// Model ids from `GET {base}/models` (`{data: [{id}]}`)
pub fn model_ids(resp: &Value) -> Vec<String> {
    resp.get("data")
        .and_then(|d| d.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(|v| v.as_str()))
                .filter(|id| !id.is_empty() && id.len() <= 200)
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default()
}

pub async fn list_models(e: &EngineEntry) -> Result<Vec<String>, String> {
    let url = format!("{}/models", e.base_url);
    let resp = with_key(client()?.get(&url), e)
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .map_err(|err| {
            if err.is_connect() {
                format!("Nothing is answering at {}. Is the server running?", e.base_url)
            } else if err.is_timeout() {
                format!("{} took too long to answer", e.base_url)
            } else {
                format!("Could not reach {}: {}", e.base_url, err)
            }
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("The server answered {} for {}", status, url));
    }
    let body: Value = resp.json().await.map_err(|err| format!("The server's model list wasn't JSON: {}", err))?;
    Ok(model_ids(&body))
}
