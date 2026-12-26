//! Durable self Item spool and creation receipts (A69).
use super::*;
use rusqlite::{params, OptionalExtension};
impl Agent {
    pub async fn record_item(&self, mut write: V) -> Result<(), String> {
        let agent = self.conf.name.clone();
        let key = text(&write["key"]);
        self.store.call(move|db|{
      let tx=db.transaction()?;
      let creating=!yes(&write["outcome"])&&!yes(&write["complete"]);
      if !creating&&!yes(&write["id"]){
         let id=tx.query_row("SELECT id FROM ln3_item_receipt WHERE agent=?1 AND key=?2",params![agent,key],|r|r.get::<_,String>(0)).optional()?;
         if let Some(id)=id{write["id"]=json!(id)}
         else if tx.prepare("SELECT 1 FROM ln3_item_spool WHERE agent=?1 AND key=?2 AND creating=1 AND rejected=0")?.exists(params![agent,key])?{write["pending_create"]=json!(true)}
      }
      tx.execute("INSERT INTO ln3_item_spool(agent,key,body,creating) VALUES (?1,?2,?3,?4)",params![agent,key,write.to_string(),creating])?;
      tx.commit()
   }).await.map_err(|_|"could not record the Onsen Item".to_owned())?;
        self.local("itemWriter.kick", V::Null);
        Ok(())
    }
}
