//! 选模型与思考档位（细则"一次会话"的"模型"）。

use crate::core::{Rc, bail_rc, err, lexists, read_text};
use crate::json::{self, Value};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ModelCfg {
    pub model: String,
    pub thinking: String,
    pub model_src: String,
    pub thinking_src: String,
}

fn agent_dir() -> String {
    std::env::var("PI_CODING_AGENT_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{}/.pi/agent", std::env::var("HOME").unwrap_or_default()))
}

/// 本机配置 <agent 目录>/pi-worker.json：这台机器派 worker 的默认模型与档位。空串 = 没配这一项。
#[derive(Debug, Default, PartialEq, Eq)]
struct Local {
    model: String,
    thinking: String,
}

/// 没有文件 = 什么都没配。文件在但读不了 / 写错 → Err（带文件路径）：静默回退会让活跑在没想到的模型上。
fn local() -> Result<Local, String> {
    let p = format!("{}/pi-worker.json", agent_dir());
    if !lexists(&p) {
        return Ok(Local::default());
    }
    let r = match std::fs::read(&p) {
        Ok(b) => parse_local(&b),
        Err(e) => Err(format!("读不了：{e}")),
    };
    r.map_err(|why| {
        format!(
            "本机配置 {p} {why}（应为 {{\"model\": \"provider/id\", \"thinking\": \"high\"}}，两个键都可省）→ exit 2"
        )
    })
}

fn parse_local(b: &[u8]) -> Result<Local, String> {
    let v = std::str::from_utf8(b)
        .ok()
        .and_then(json::parse)
        .ok_or("不是合法 JSON")?;
    if !v.is_obj() {
        return Err("顶层不是对象".into());
    }
    let word = |k: &str| match v.get(k) {
        None => Ok(String::new()),
        Some(Value::Str(s)) if !s.is_empty() && !s.contains(char::is_whitespace) => Ok(s.clone()),
        Some(_) => Err(format!("的 {k} 不是不含空白的非空字符串")),
    };
    let (model, thinking) = (word("model")?, word("thinking")?);
    if !model.is_empty()
        && !model
            .split_once('/')
            .is_some_and(|(p, id)| !p.is_empty() && !id.is_empty())
    {
        return Err(format!("的 model 不是 provider/id 形状：{model}"));
    }
    Ok(Local { model, thinking })
}

/// 派发时先看一眼配置：写错了当场报，不等后台任务起来才失败。
pub fn check_local() -> Result<(), String> {
    local().map(|_| ())
}

/// pi 设置里的 defaultThinkingLevel（同 bash 版：python 打印 `.get(…, "")` 的 str()）。
fn global_thinking() -> String {
    let Some(text) = read_text(&format!("{}/settings.json", agent_dir())) else {
        return String::new();
    };
    let Some(v) = json::parse(&text) else {
        return String::new();
    };
    match v.get("defaultThinkingLevel") {
        None => String::new(),
        Some(x) => py_str(x),
    }
}

/// Python str() 的近似（标量足够）。
fn py_str(v: &Value) -> String {
    match v {
        Value::Str(s) => s.clone(),
        Value::Null => "None".into(),
        Value::Bool(true) => "True".into(),
        Value::Bool(false) => "False".into(),
        Value::Num(n) => n.clone(),
        Value::Arr(_) | Value::Obj(_) => json::dump(v),
    }
}

/// 模型与档位各自按 命令行 > 本机配置 > 继承主会话（含 opus-5-5 → Astra）取；本机配置写错 → Err。
/// strict：pi 外既没给 --model、本机配置也没有 model 就 exit 2（一次会话）；带验收模式下不 strict，交给会话再判。
pub fn resolve(strict: bool, in_model: &str, in_thinking: &str) -> Result<ModelCfg, String> {
    let conf = local()?;
    let mut model = in_model.to_string();
    let mut thinking = in_thinking.to_string();
    let mut model_src = "explicit".to_string();
    let mut thinking_src = if in_thinking.is_empty() {
        String::new()
    } else {
        "explicit".to_string()
    };
    if thinking.is_empty() && !conf.thinking.is_empty() {
        thinking = conf.thinking;
        thinking_src = "config".into();
    }
    // 换掉的只是模型：没给档位时照旧跟主会话（配置来的模型与 astra-default 同样处理）
    let inherit_thinking = |thinking: &mut String, src: &mut String| {
        if thinking.is_empty() {
            *thinking = std::env::var("PI_REASONING_LEVEL").unwrap_or_default();
            if !thinking.is_empty() {
                *src = "inherited".into();
            }
        }
    };
    if model.is_empty() && !conf.model.is_empty() {
        model = conf.model;
        model_src = "config".into();
        inherit_thinking(&mut thinking, &mut thinking_src);
    } else if model.is_empty() {
        let prov = std::env::var("PI_PROVIDER").unwrap_or_default();
        let pm = std::env::var("PI_MODEL").unwrap_or_default();
        if prov.is_empty() || pm.is_empty() {
            if strict {
                err(
                    "pi-worker: 不在 pi 会话里（无 PI_PROVIDER/PI_MODEL），须显式给 --model provider/id（或在本机配置 pi-worker.json 里配 model）",
                );
                bail_rc(Rc::Usage);
            }
            return Ok(ModelCfg {
                model: String::new(),
                thinking,
                model_src: String::new(),
                thinking_src,
            });
        }
        model = format!("{prov}/{pm}");
        model_src = "inherited".into();
        inherit_thinking(&mut thinking, &mut thinking_src);
        // 主会话是 anthropic/claude-opus-5-5：设了 PI_WORKER_OPUS_DEFAULT=swap 时 worker 换成 openai-codex/gpt-6.3-astra；
        // 不设就照常继承。档位照旧继承。Astra 不可用时的自动回退尚未实现（另立单）。
        if prov == "anthropic"
            && pm == "claude-opus-5-5"
            && std::env::var("PI_WORKER_OPUS_DEFAULT").unwrap_or_default() == "swap"
        {
            model = "openai-codex/gpt-6.3-astra".into();
            model_src = "astra-default".into();
        }
    }
    if thinking.is_empty() {
        thinking = global_thinking();
        thinking_src = if thinking.is_empty() {
            "pi-default".into()
        } else {
            "global".into()
        };
    }
    Ok(ModelCfg {
        model,
        thinking,
        model_src,
        thinking_src,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(m: &str, t: &str) -> Result<Local, String> {
        Ok(Local {
            model: m.into(),
            thinking: t.into(),
        })
    }

    #[test]
    fn local_config_accepts_either_key_and_nested_ids() {
        assert_eq!(parse_local(b"{}"), cfg("", ""));
        assert_eq!(
            parse_local(br#"{"model":"p/a/b:x","thinking":"low"}"#),
            cfg("p/a/b:x", "low")
        );
        assert_eq!(parse_local(br#"{"thinking":"high"}"#), cfg("", "high"));
    }

    #[test]
    fn local_config_rejects_everything_else() {
        for bad in [
            "",
            "{",
            "[]",
            "{} x",
            r#""p/m""#,
            r#"{"model":1}"#,
            r#"{"model":null}"#,
            r#"{"model":""}"#,
            r#"{"model":"nope"}"#,
            r#"{"model":"/m"}"#,
            r#"{"model":"p/"}"#,
            r#"{"model":"p/a b"}"#,
            r#"{"model":"p/m","thinking":3}"#,
            r#"{"thinking":""}"#,
        ] {
            assert!(parse_local(bad.as_bytes()).is_err(), "{bad}");
        }
        assert!(parse_local(b"{\"model\":\"p/\xff\"}").is_err());
    }
}
