//! 用与app完全相同的client构造(reqwest Jar + cookie_provider)走一遍baozimh反爬流程，
//! 验证cookie jar是否把403的`__Host-gk_browser_*`会话cookie带上verify请求。
//! 失败时打印verify响应，复现`binding_mismatch`就能定位到jar问题。

use std::sync::Arc;
use std::time::Duration;

use reqwest::cookie::Jar;
use sha2::{Digest, Sha256};

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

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

/// 对着真实站点(www.baozimh.com)验证，默认跳过，手动跑:
/// `cargo test --test gatekeeper_flow -- --ignored --nocapture`
#[tokio::test]
#[ignore]
async fn gatekeeper_flow_with_reqwest_jar() {
    let jar = Arc::new(Jar::default());
    let client = reqwest::ClientBuilder::new()
        .cookie_provider(jar.clone())
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap();

    // 1. 首次GET：403 + 挑战页(Set-Cookie: __Host-gk_browser_*)
    let resp = client
        .get("https://www.baozimh.com/list/new")
        .header("user-agent", UA)
        .header("accept", "text/html,application/xhtml+xml")
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let html = resp.text().await.unwrap();
    assert_eq!(status, 403, "首次请求应被挑战拦截");
    assert!(html.contains("challengeId"), "应是挑战页");

    // 2. 解析挑战字段
    let field = |name: &str| -> String {
        let pattern = format!(r#"{name}:"([^"]+)""#);
        regex::Regex::new(&pattern).unwrap().captures(&html).unwrap()[1].to_string()
    };
    let challenge_id = field("challengeId");
    let ticket = field("ticket");
    let verify_url = field("verifyUrl");
    let difficulty_bits: u32 = regex::Regex::new(r"difficultyBits:(\d+)")
        .unwrap()
        .captures(&html)
        .unwrap()[1]
        .parse()
        .unwrap();

    // 3. PoW
    let prefix = format!("gatekeeper-pow-v1:{challenge_id}:");
    let mut nonce = 0u64;
    loop {
        let digest = Sha256::digest(format!("{prefix}{nonce}").as_bytes());
        let hex = hex::encode(digest);
        if leading_zero_bits(&hex) >= difficulty_bits {
            break;
        }
        nonce += 1;
    }
    println!("nonce={nonce}");

    // 4. verify(带jar里的挑战cookie，header与extractor模板一致)
    let verify_resp = client
        .post(format!("https://www.baozimh.com{verify_url}"))
        .json(&serde_json::json!({
            "challenge_id": challenge_id,
            "ticket": ticket,
            "nonce": nonce.to_string(),
        }))
        .header("accept", "application/json")
        .header("origin", "https://www.baozimh.com")
        .send()
        .await
        .unwrap();
    let verify_status = verify_resp.status();
    let verify_body = verify_resp.text().await.unwrap();
    println!("verify status={verify_status} body={verify_body}");
    assert!(
        verify_body.contains("\"passed\""),
        "verify应通过，实际: {verify_body}"
    );
}
