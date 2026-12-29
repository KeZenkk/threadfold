//! Derived CDS index only. Fold commits stay exclusively in the parent.
use crate::{config::ServiceConfig,domain::{OwnerType,TopicKey}};
use anyhow::{ensure,Result};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::HashSet,fs,path::Path,time::Duration};
use tokio::io::{AsyncBufReadExt,AsyncReadExt,AsyncWriteExt,BufReader};
use uuid::Uuid;

#[derive(Deserialize)]
struct Route { topic: TopicKey, kind: String }
#[derive(Deserialize)]
struct Catalog { version: u8, rows: Vec<Route>, pin: Value }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Frame {
    id: Uuid,
    #[serde(default)]
    digest: String,
    error: Option<String>,
    rows: Option<Box<serde_json::value::RawValue>>,
}

pub fn enabled(cfg:&ServiceConfig)->bool {
    cfg.app_data.join("fold-profile").try_exists().unwrap_or(true) || std::env::var_os("VCP_CDS_FOLD_PIPE").is_some()
}
fn regular(p:&Path)->Result<Vec<u8>> {
    let meta=fs::symlink_metadata(p)?;
    ensure!(meta.is_file() && meta.len()<= 16*1024*1024,"invalid fold marker");
    Ok(fs::read(p)?)
}
fn segment(s:&str)->bool { (1..=180).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-')) }
pub fn catalog(cfg:&ServiceConfig)->Result<HashSet<TopicKey>> {
    if !enabled(cfg) { return Ok(HashSet::new()) }
    let profile=regular(&cfg.app_data.join("fold-profile"))?;
    let doc:Catalog=serde_json::from_slice(&regular(&cfg.app_data.join("fold-routes/routes.json"))?)?;
    ensure!(doc.version==3 && !profile.is_empty() && doc.pin["profileId"].as_str().map(str::as_bytes)==Some(profile.as_slice()),"invalid fold catalog");
    let mut keys=HashSet::new();let mut seen=HashSet::new();
    for row in doc.rows {
        let t=row.topic;
        ensure!(t.owner_type==OwnerType::Agent && segment(&t.owner_id) && segment(&t.topic_id) && seen.insert((t.owner_id.to_ascii_lowercase(),t.topic_id.to_ascii_lowercase())),"invalid fold identity");
        match row.kind.as_str(){"original"=>(),"creating"|"pilot"=>{ keys.insert(t); },_=>anyhow::bail!("invalid route")}
    }
    Ok(keys)
}
pub fn reserved(cfg:&ServiceConfig,owner:&str,topic:&str)->Result<bool>{
    Ok(catalog(cfg)?.iter().any(|k|k.owner_id.eq_ignore_ascii_case(owner.trim_end_matches([' ','.']))&&k.topic_id.eq_ignore_ascii_case(topic.trim_end_matches([' ','.']))))
}

// Exchanges are serialized by reconcile_lock. A cancelled frame cannot satisfy
// a different request. No caller-supplied file names, sockets or model commands.
pub async fn read(topic: Option<&TopicKey>, count: usize, known: Option<&str>) -> Result<Option<(Vec<Value>,i64,String)>> {
    ensure!(std::env::var("VCP_CDS_FOLD_PIPE").as_deref()==Ok("1"), "fold source unavailable");
    let id=Uuid::new_v4();
    let request=serde_json::json!({"id":id,"topic":topic,"count":count,"known":known});
    let frame=tokio::time::timeout(Duration::from_secs(12),async {
        let mut out=tokio::io::stdout();
        out.write_all(format!("FOLD_READ_V1 {request}\n").as_bytes()).await?;
        out.flush().await?;
        let mut bytes=Vec::new();
        BufReader::new(tokio::io::stdin().take(32*1024*1024+1)).read_until(b'\n',&mut bytes).await?;
        ensure!(bytes.last()==Some(&b'\n')&&bytes.len()<=32*1024*1024,"invalid snapshot frame");
        Ok::<Frame,anyhow::Error>(serde_json::from_slice(&bytes)?)
    }).await??;
    ensure!(id==frame.id,"stale snapshot frame");
    if let Some(error) = frame.error {
        ensure!(error != "FOLD_INDEX_CHANGED", "FOLD_INDEX_CHANGED");
        anyhow::bail!("FOLD_SOURCE_UNAVAILABLE");
    }
    if let Some(rows)=frame.rows {
        let raw=rows.get().as_bytes();
        ensure!(topic.is_some() && crate::ingest::sha256_hex(raw)==frame.digest,"bad Fold frame digest");
        return Ok(Some((serde_json::from_slice(raw)?,raw.len() as i64,frame.digest)));
    }
    ensure!(if topic.is_none(){ count==0 && frame.digest.is_empty() }else{known==Some(frame.digest.as_str())},"unknown Fold version");
    Ok(None)
}
