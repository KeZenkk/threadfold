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
    read_catalog(cfg, None)
}
pub fn check_role(cfg:&ServiceConfig, index_only:bool)->Result<()> {
    read_catalog(cfg, Some(index_only)).map(|_| ())
}
fn read_catalog(cfg:&ServiceConfig, index_only:Option<bool>)->Result<HashSet<TopicKey>> {
    if !enabled(cfg) { return Ok(HashSet::new()) }
    let profile=regular(&cfg.app_data.join("fold-profile"))?;
    let doc:Catalog=serde_json::from_slice(&regular(&cfg.app_data.join("fold-routes/routes.json"))?)?;
    ensure!(doc.version==3 && !profile.is_empty() && doc.pin["profileId"].as_str().map(str::as_bytes)==Some(profile.as_slice()),"invalid fold catalog");
    if let Some(expected)=index_only {
        ensure!(expected == (doc.pin["daily"] == true), "Fold service role mismatch");
        ensure!(!expected || doc.rows.iter().all(|row| row.kind != "original"), "mixed daily profile");
    }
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

// An idle daily index must release its database when the desktop disappears.
// One blocking reader owns the private pipe; a separate EOF reader would steal
// replies. A detached OS thread does not block Tokio shutdown on an idle stdin.
const MAX_FRAME: usize = 32 * 1024 * 1024;
type Inbox = tokio::sync::Mutex<tokio::sync::mpsc::Receiver<Vec<u8>>>;
static DAILY_INBOX: std::sync::OnceLock<Inbox> = std::sync::OnceLock::new();

pub fn watch_parent(cancel: tokio_util::sync::CancellationToken) -> Result<()> {
    let (tx, rx) = tokio::sync::mpsc::channel(1);
    ensure!(DAILY_INBOX.set(Inbox::new(rx)).is_ok(), "duplicate daily reader");
    std::thread::Builder::new().name("daily-index-pipe".into()).spawn(move || {
        use std::io::{BufRead, Read};
        let mut input = std::io::stdin().lock();
        loop {
            let mut bytes = Vec::new();
            let line = input.by_ref().take(MAX_FRAME as u64 + 1).read_until(b'\n', &mut bytes);
            if line.is_err() || bytes.last() != Some(&b'\n') || bytes.len() > MAX_FRAME
                || tx.try_send(bytes).is_err() {
                break;
            }
        }
        cancel.cancel();
    })?;
    Ok(())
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
        let bytes = if let Some(inbox) = DAILY_INBOX.get() {
            inbox.lock().await.recv().await.ok_or_else(|| anyhow::anyhow!("Fold parent left"))?
        } else {
            let mut bytes = Vec::new();
            BufReader::new(tokio::io::stdin().take(MAX_FRAME as u64 + 1)).read_until(b'\n', &mut bytes).await?;
            ensure!(bytes.last()==Some(&b'\n')&&bytes.len()<=MAX_FRAME,"invalid snapshot frame");
            bytes
        };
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
