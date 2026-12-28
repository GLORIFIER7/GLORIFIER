#![forbid(unsafe_code)]

use glorifier_memory::{v2::ScopedHistory, validate_scoped_count};
use std::env;
use std::fs::File;
use std::io::BufReader;
use std::process::ExitCode;

fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(1).peekable();
    let version_2 = args.next_if(|flag| flag == "--v2").is_some();
    let path = args.next().ok_or_else(usage)?;
    let tenant = args
        .next()
        .and_then(|v| v.into_string().ok())
        .ok_or_else(usage)?;
    let subject = args
        .next()
        .and_then(|v| v.into_string().ok())
        .ok_or_else(usage)?;
    if args.next().is_some() {
        return Err(usage());
    }
    // This CLI only accepts ordinary local files. It is not a sandbox for
    // arbitrary paths: the operator must control the local file and directory.
    if !std::fs::metadata(&path)
        .map_err(|_| "cannot inspect input file")?
        .is_file()
    {
        return Err("input must be a regular file".to_owned());
    }
    let file = File::open(path).map_err(|_| "cannot open input file")?;
    if !file
        .metadata()
        .map_err(|_| "cannot inspect opened file")?
        .is_file()
    {
        return Err("input must be a regular file".to_owned());
    }
    if version_2 {
        let history = ScopedHistory::from_reader(BufReader::new(file), &tenant, &subject)
            .map_err(|err| err.to_string())?;
        println!(
            "VALIDATED {} revisions of {} scoped memory records (no import performed, digests not checked)",
            history.revisions(),
            history.len()
        );
        return Ok(());
    }
    let count = validate_scoped_count(BufReader::new(file), &tenant, &subject)
        .map_err(|err| err.to_string())?;
    // No content, keys, paths, identifiers or source claims in stdout.
    println!(
        "VALIDATED {} scoped memory records (no import performed)",
        count
    );
    Ok(())
}

fn usage() -> String {
    "Usage: glorifier-memory-reader [--v2] <records.jsonl> <expected-tenant> <expected-subject>"
        .to_owned()
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("INVALID memory export: {message}");
            ExitCode::from(1)
        }
    }
}
