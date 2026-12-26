//! The conversation side's shared screen, journal projection and status record.
//! Consumers in command control, duty and the status sender attach here.
#![allow(dead_code)] // Public entry points used by adjacent ports when merged.

#[macro_use]
mod util;
pub mod diagnostics;
pub mod facts;
pub mod judge;
pub mod pane;
pub mod program;
pub mod reader;
pub mod registry;
pub mod runtime;
pub mod screen;
pub mod settings;
pub mod tap;
pub mod view;
