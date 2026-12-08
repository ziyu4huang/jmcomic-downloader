//! 用与app相同的HTTP客户端(reqwest + cookie_provider(Jar)，TLS后端也相同)对着真实站点
//! 走一遍baozimh的反爬流程，验证jar能否把两颗cookie都带上:
//!   GET → 403 + 会话cookie(`__Host-gk_browser_*`) + 挑战
//!   → 解PoW → verify → 通过，响应种下通行cookie(`__Host-gk_clearance_*`)
//!   → 重新GET放行，别的路径也放行(通行cookie全站有效)
//! Node的fetch(undici)与curl的TLS指纹都和app不同，所以这一步只能在Rust这边验证。
//!
//! 默认跳过(会访问线上站点)，手动跑: `cargo test --test gatekeeper_flow -- --ignored --nocapture`

use std::sync::Arc;
use std::time::Duration;

use regex::Regex;
use reqwest::cookie::Jar;
use sha2::{Digest, Sha256};

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const ORIGIN: &str = "https://www.baozimh.com";

fn leading_zero_bits(digest_hex: &str) -> u32 {
    let mut bits = 0u32;
    for digit in digest_hex.chars() {
        if digit == '0' {
            bits += 4;
            continue;
        }
        let value = digit.to_digit(16).unwrap();
        bits += value.leading_zeros() - 28;
        break;
    }
    bits
}

/// 从挑战页里取出`name:"value"`或`name:123`形式的字段
fn field(html: &str, pattern: &str) -> String {
    let regex = Regex::new(pattern).unwrap();
    regex
        .captures(html)
        .unwrap_or_else(|| panic!("挑战页里找不到字段: {pattern}"))[1]
        .to_string()
}

#[tokio::test]
#[ignore]
async fn gatekeeper_flow_with_reqwest_jar() {
    let jar = Arc::new(Jar::default());
    let client = reqwest::ClientBuilder::new()
        .cookie_provider(jar.clone())
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap();
    let get = |url: &str| {
        client
            .get(url)
            .header("user-agent", UA)
            .header("accept", "text/html,application/xhtml+xml")
            .send()
    };

    // 1. 首次GET: 403 + 挑战页(Set-Cookie: __Host-gk_browser_*)
    let resp = get(&format!("{ORIGIN}/list/new")).await.unwrap();
    let status = resp.status();
    let html = resp.text().await.unwrap();
    assert_eq!(status, 403, "首次请求应被挑战拦截");
    assert!(html.contains("challengeId"), "应是挑战页");

    // 2. 解PoW(与模板相同的算法: nonce从0递增，取第一个满足难度的)
    let challenge_id = field(&html, r#"challengeId:"(\w+)""#);
    let ticket = field(&html, r#"ticket:"([^"]+)""#);
    let verify_url = field(&html, r#"verifyUrl:"([^"]+)""#);
    let difficulty_bits: u32 = field(&html, r"difficultyBits:(\d+)").parse().unwrap();
    let prefix = format!("gatekeeper-pow-v1:{challenge_id}:");
    let mut nonce = 0u64;
    loop {
        let digest = Sha256::digest(format!("{prefix}{nonce}").as_bytes());
        if leading_zero_bits(&hex::encode(digest)) >= difficulty_bits {
            break;
        }
        nonce += 1;
    }
    println!("nonce={nonce} 难度={difficulty_bits}比特");

    // 3. verify: 不手动写cookie，全靠jar带上会话cookie
    let verify = client
        .post(format!("{ORIGIN}{verify_url}"))
        .json(&serde_json::json!({
            "challenge_id": challenge_id,
            "ticket": ticket,
            "nonce": nonce.to_string(),
        }))
        .header("accept", "application/json")
        .header("origin", ORIGIN)
        .send()
        .await
        .unwrap();
    let verify_status = verify.status();
    let verify_headers = verify.headers().clone();
    let verify_body = verify.text().await.unwrap();
    println!("verify status={verify_status} body={verify_body}");
    assert!(verify_body.contains("\"passed\""), "verify应通过，实际: {verify_body}");
    let sets_clearance = verify_headers
        .get("set-cookie")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("__Host-gk_clearance_"));
    assert!(sets_clearance, "verify通过后应种下通行cookie(__Host-gk_clearance_*)");

    // 4. 重新GET: jar里的会话cookie+通行cookie一起带上 → 放行
    for path in ["/list/new", "/", "/classify?region=cn"] {
        let resp = get(&format!("{ORIGIN}{path}")).await.unwrap();
        let status = resp.status();
        let bytes = resp.bytes().await.unwrap().len();
        println!("GET {path} → {status} ({bytes}字节)");
        assert_eq!(status, 200, "通过挑战后 {path} 应放行(jar没有带上通行cookie?)");
    }
}
