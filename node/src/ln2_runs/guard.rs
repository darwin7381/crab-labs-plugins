//! A39–41. Child PreToolUse. Paths are resolved at hook time, against the
//! original workspace even when the tool has changed directory.
use super::*;
pub const BIN:&str="bin/ holds the svc wrapper, the barrier of the lanes: no lane writes, moves, deletes or copies it.";
pub const MEMORY:&str="lanes cannot modify memory, .lanes/ or CLAUDE.md through the shell. Use ledger_write(kind=memory_proposal) or escalate.";
pub const RESTRICTED:&str="reflex synthesis curator mail";
pub fn only_append(f:&str)->String{format!("{} is a file lanes may only ADD to: use append_file(path=\"{}\", text=...) to put text at its end. Nothing already in it can be changed (Write, Edit and shell writes are refused).",f,f)}
pub fn claim(f:&str)->String{format!("claim the file first: claim_file(path=\"{f}\", why=...). If another lane holds it you will be told who.")}
pub fn real(path:&Path)->PathBuf{
    // Canonicalize every existing component, including a symlink to a yet
    // nonexistent file. Keep the unresolved suffix in kernel traversal order.
    fn walk(path:&Path,limit:&mut usize)->PathBuf{
        let mut out=PathBuf::new();
        for c in path.components(){
            match c{
                std::path::Component::ParentDir=>{out.pop();}
                std::path::Component::CurDir=>()
                _=>{
                    out.push(c);
                    if *limit>0{if let Ok(link)=fs::read_link(&out){*limit-=1;out.pop();out=walk(&out.join(link),limit)}}
                }
            }
        }out
    }
    walk(path,&mut 40)
}
pub fn path_of(cwd:&Path,raw:&str)->PathBuf{
    let path=if raw=="~"||raw.starts_with("~/"){PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(raw.strip_prefix("~/").unwrap_or(""))}else{cwd.join(raw)};
    real(&path)
}
fn declared(ws:&Path,ld:&Path,mem:&Path)->HashSet<PathBuf>{
    let mut result=HashSet::new();
    let Ok(text)=fs::read_to_string(ld.join("appendable.txt"))else{return result};
    let anchors=fs::read_to_string(ws.join("knowledge/REANCHOR.md")).unwrap_or_default();
    let anchors=captures(r"`([^`\s]+\.md)`|定錨檔：\s*([^\s|｜)）`]+\.md)",&anchors).filter_map(|m|{
        let p=if m[1].is_empty(){m[2]}else{m[1]};(!p.starts_with(['/','~'])).then(||real(&ws.join(p)))
    }).collect::<HashSet<_>>();
    for t in text.lines().map(str::trim).filter(|t|!t.is_empty()&&!t.starts_with(['#','/','~'])){
        let path=evidence::resolve(ws,t);
        if path==ws||!path.starts_with(ws)||path.symlink_metadata().is_ok_and(|m|!m.is_file()){continue}
        let rp=real(&path);
        let ext=rp.extension().unwrap_or_default().to_string_lossy().to_lowercase();
        let name=rp.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
        if !rp.starts_with(ws)||!has("md txt log csv tsv jsonl",&ext)||has("claude.md reanchor.md memory.md",&name){continue}
        if ".lanes .secrets .git .claude bin .telegram-state .agent-inbox-state node_modules knowledge/lines".split(' ').any(|d|rp.starts_with(ws.join(d)))||rp.starts_with(ld)||rp.starts_with(mem)||anchors.contains(&rp){continue}
        result.insert(rp);
    }result
}
pub struct Guard{
    pub ws:PathBuf,pub cwd:PathBuf,pub roots:Vec<PathBuf>,pub memory:PathBuf,pub kind:String,pub writer:bool,pub anchor:Option<PathBuf>,pub declared:HashSet<PathBuf>,pub claimed:HashSet<PathBuf>,
    pub allow:String,pub ports:String,pub logos:String,
}
pub struct Refusal{pub why:String,pub file:Option<String>}
impl Refusal{pub fn command(why:impl Into<String>)->Self{Self{why:why.into(),file:None}}}
impl Guard{
    pub fn load(p:&V,lane:&str,env:impl Fn(&str)->String)->Self{
        let cwd=p["cwd"].as_str().filter(|x|!x.is_empty()).map(PathBuf::from).unwrap_or_else(||std::env::current_dir().unwrap_or_default());
        let workspace=env("LANES_WORKSPACE");
        let ws=real(if workspace.is_empty(){&cwd}else{Path::new(&workspace)});
        let mut roots=vec![];
        let mut root=|k|{let path=env(k);if path.is_empty(){return PathBuf::from("/nonexistent")}let rp=real(Path::new(&path));roots.push(rp.clone());rp};
        let memory=root("LANES_MEMORY_DIR");let dir=root("LANES_DIR");
        let kind=env("LANE_KIND");
        let state=fs::read(dir.join("state.json")).ok().and_then(|v|serde_json::from_slice::<V>(&v).ok()).unwrap_or_default();
        let claimed=state["claims"].as_object().into_iter().flat_map(|m|m.iter()).filter(|(_,v)|v["lane"]==lane).map(|(p,_)|real(Path::new(p))).collect();
        let l=&state["lanes"][lane];
        let anchor=if kind=="worker"&&l["kind"]=="worker"&&l["status"]!="closed"&&yes(&l["anchor"]){
            let rp=real(&ws.join(s(&l["anchor"])));
            (rp.starts_with(ws.join("knowledge/lines"))&&rp.to_string_lossy().ends_with(".md")).then_some(rp)
        }else{None};
        let writer=kind=="curator"&&!lane.is_empty()&&fs::read_to_string(dir.join("run/memory-writer")).is_ok_and(|x|x.trim()==lane);
        let declared=declared(&ws,&dir,&memory);
        let addr=env("GENESIS_LOGOS_URL");let addr=if addr.is_empty(){env("LANES_LOGOS_URL")}else{addr};
        let logos=find(r"(?i)^[a-z]+://([^/\s]+)",addr.trim()).map(|m|m[1].to_lowercase()).unwrap_or_default();
        Self{ws,cwd,roots,memory,kind,writer,anchor,declared,claimed,allow:env("LANES_SVC_ALLOW"),ports:env("LANES_SERVICE_PORTS"),logos}
    }
    pub fn shown(&self,p:&Path)->String{
        if p==self.ws{".".into()}else{p.strip_prefix(&self.ws).unwrap_or(p).to_string_lossy().into_owned()}
    }
    pub fn refuse(&self,rp:&Path,why:impl Into<String>)->Refusal{Refusal{why:why.into(),file:Some(self.shown(rp))}}
    pub fn knowledge(&self)->String{
        let mut msg="lanes do not write knowledge/ (the anchor files, knowledge/REANCHOR.md and the other knowledge files are the main's). Your record is your receipt and the ledger: put it there, or hand the change to the main with handoff_main.".to_owned();
        if self.kind=="worker"{msg+=" A worker lane writes exactly one file there: its own anchor file, the path in its 〔車道資訊〕 block (knowledge/lines/...)."}msg
    }
    fn curator(&self,tool:&str,i:&V,rp:&Path)->Option<String>{
        let keep="the curator only adds to memory: a new file, or an Edit whose new_string keeps the old text (a mark such as 建議刪除 added next to it). What the main wrote is not overwritten or removed: file a memory_proposal 「建議刪除：…（理由）」 for the main instead.";
        let edits=match tool{
            "Write"=>return rp.exists().then(||format!("{keep} ({} exists: a Write would replace it.)",rp.file_name().unwrap_or_default().to_string_lossy())),
            "Edit"=>std::slice::from_ref(i),"MultiEdit"=>list(&i["edits"]),_=>return Some(keep.into())
        };
        for edit in edits{let old=string(&edit["old_string"]);if !old.is_empty()&&!string(&edit["new_string"]).contains(&old){return Some(format!("{keep} (this edit removes 「{}」.)",old.chars().take(80).collect::<String>()))}}
        None
    }
    pub fn native(&self,tool:&str,i:&V)->Option<Refusal>{
        if !has("Write Edit MultiEdit NotebookEdit",tool){return None}
        let f=if yes(&i["file_path"]){s(&i["file_path"])}else{s(&i["notebook_path"])};
        let rp=path_of(&self.cwd,f);let kind=&self.kind;
        let why=if rp.starts_with(&self.memory)&&self.writer{self.curator(tool,i,&rp)?}
        else if rp==real(&self.cwd.join("CLAUDE.md"))||self.roots.iter().any(|p|rp.starts_with(p)){format!("lanes cannot write {f}: memory, the focus card and .lanes/ have a single writer (the main). Use ledger_write(kind=memory_proposal) for something worth remembering, or escalate.")}
        else if self.declared.contains(&rp){only_append(f)}
        else if rp.starts_with(self.ws.join("bin")){BIN.into()}
        else if rp.starts_with(self.ws.join("knowledge")){if self.anchor.as_ref()==Some(&rp){return None}self.knowledge()}
        else if rp!=self.ws&&rp.starts_with(&self.ws){
            if has(RESTRICTED,kind){if rp.starts_with(self.ws.join("out")){return None}
                format!("a {kind} lane does not edit workspace files ({f}). Use out/ for scratch files, or hand the change to the main with handoff_main.")
            }else if !self.claimed.contains(&rp){claim(f)}else{return None}
        }else{return None};
        Some(self.refuse(&rp,why))
    }
}
