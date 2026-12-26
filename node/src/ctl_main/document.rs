//! Ordered JSON for settings and manifests. serde_json::Value alone sorts
//! object keys, losing the ordering needed for canonical model lookup and undo.
use super::*;
use serde::{
    de::{MapAccess, Visitor},
    ser::SerializeMap,
    Deserialize, Deserializer, Serialize, Serializer,
};

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum Json {
    Object(#[serde(deserialize_with = "object")] Vec<(String, Json)>),
    Array(Vec<Json>),
    Scalar(Value),
}

fn object<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<(String, Json)>, D::Error> {
    struct Fields;
    impl<'de> Visitor<'de> for Fields {
        type Value = Vec<(String, Json)>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("a JSON object")
        }
        fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
            let mut fields: Self::Value = vec![];
            while let Some((k, v)) = map.next_entry::<String, Json>()? {
                if let Some((_, old)) = fields.iter_mut().find(|(name, _)| name == &k) {
                    *old = v;
                } else {
                    fields.push((k, v));
                }
            }
            Ok(fields)
        }
    }
    d.deserialize_map(Fields)
}
impl Serialize for Json {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Scalar(v) => v.serialize(s),
            Self::Array(v) => v.serialize(s),
            Self::Object(fields) => {
                let mut map = s.serialize_map(Some(fields.len()))?;
                for (k, v) in fields {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}
impl Json {
    pub fn parse(s: &str) -> Result<Self, String> {
        serde_json::from_str(s).map_err(|e| e.to_string())
    }
    pub fn load(path: &Path) -> Result<Self, String> {
        Self::parse(&std::fs::read_to_string(path).map_err(|e| e.to_string())?)
    }
    pub fn save(&self, services: &dyn Services, path: &Path, previous: Option<&str>) -> Result<bool, String> {
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())? + "\n";
        services.replace(path, &text, previous)
    }
    pub fn empty() -> Self {
        Self::Object(vec![])
    }
    pub fn is_object(&self) -> bool {
        matches!(self, Self::Object(_))
    }
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Scalar(Value::Null))
    }
    pub fn truthy(&self) -> bool {
        match self {
            Self::Scalar(v) => truthy(v),
            _ => true,
        }
    }
    pub fn string(s: &str) -> Self {
        Self::Scalar(Value::String(s.into()))
    }
    pub fn as_str(&self) -> Option<&str> {
        if let Self::Scalar(v) = self {
            v.as_str()
        } else {
            None
        }
    }
    pub fn keys(&self) -> Vec<String> {
        if let Self::Object(m) = self {
            m.iter().map(|(k, _)| k.clone()).collect()
        } else {
            vec![]
        }
    }
    pub fn get(&self, k: &str) -> Option<&Self> {
        let Self::Object(m) = self else { return None };
        m.iter().find(|(name, _)| name == k).map(|(_, v)| v)
    }
    pub fn get_mut(&mut self, k: &str) -> Option<&mut Self> {
        let Self::Object(m) = self else { return None };
        m.iter_mut().find(|(name, _)| name == k).map(|(_, v)| v)
    }
    pub fn set(&mut self, k: &str, want: Option<&Self>, order: &[String]) -> bool {
        let Self::Object(m) = self else { return false };
        if let Some(i) = m.iter().position(|(name, _)| name == k) {
            if let Some(v) = want {
                if &m[i].1 == v {
                    return false;
                }
                m[i].1 = v.clone();
            } else {
                m.remove(i);
            }
        } else if let Some(v) = want {
            m.push((k.into(), v.clone()));
            if !order.is_empty() {
                m.sort_by_key(|(name, _)| order.iter().position(|x| x == name).unwrap_or(order.len()));
            }
        } else {
            return false;
        }
        true
    }
}
