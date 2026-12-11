//! The plans, on a lab: a network, two machines on
//! its cable, and a Server on one of them.

use beatbox_engine::{ResourceKind, Resources};
use beatbox_environment::{Ceiling, Gearbox, Part, admit, need};

fn part(id: &str, driven_by: &[&str], memory_mb: f64) -> Part {
    Part {
        id: id.into(),
        name: id.into(),
        driven_by: driven_by.iter().map(|d| (*d).into()).collect(),
        allotment: Resources::new([(ResourceKind::Memory, memory_mb)]).unwrap(),
    }
}

/// Given out of order on purpose: the gearbox puts drivers first.
fn lan() -> Gearbox {
    Gearbox::new(vec![
        part("srv", &["office", "lan"], 640.0),
        part("sales", &["lan"], 4096.0),
        part("office", &["lan"], 3072.0),
        part("lan", &[], 100.0),
    ])
    .unwrap()
}

fn ids(parts: Vec<&Part>) -> Vec<&str> {
    parts.into_iter().map(|p| p.id.as_str()).collect()
}

fn on<'a>(these: &'a [&'a str]) -> impl Fn(&str) -> bool + 'a {
    move |id| these.contains(&id)
}

#[test]
fn starts_drivers_first_and_stops_them_last() {
    let gearbox = lan();
    assert_eq!(
        ids(gearbox.start(on(&[]), &[])),
        ["lan", "sales", "office", "srv"]
    );
    let all = ["lan", "sales", "office", "srv"];
    assert_eq!(
        ids(gearbox.stop(on(&all))),
        ["srv", "office", "sales", "lan"]
    );
}

#[test]
fn starting_skips_what_is_on_and_what_was_left_off() {
    let gearbox = lan();
    assert_eq!(
        ids(gearbox.start(on(&["lan"]), &[])),
        ["sales", "office", "srv"]
    );
    // "Start without office" leaves its Server off too.
    assert_eq!(ids(gearbox.start(on(&[]), &["office"])), ["lan", "sales"]);
}

#[test]
fn a_part_with_its_driver_off_is_refused_by_name() {
    let gearbox = lan();
    let refused = gearbox.may_start("srv", on(&["lan"])).unwrap_err();
    assert_eq!(refused.code, "environment.driver_off");
    assert_eq!(refused.values["driver"], "office");
    assert!(gearbox.may_start("srv", on(&["lan", "office"])).is_ok());
    // "Start the network too": the chain up to the part, and nothing beside it.
    assert_eq!(ids(gearbox.chain("srv", on(&[]))), ["lan", "office", "srv"]);
}

#[test]
fn what_stops_with_a_part_is_what_it_drives() {
    let gearbox = lan();
    let all = ["lan", "sales", "office", "srv"];
    assert_eq!(ids(gearbox.cascade("office", on(&all))), ["srv"]);
    assert_eq!(
        ids(gearbox.cascade("lan", on(&all))),
        ["srv", "office", "sales"]
    );
    assert!(gearbox.cascade("sales", on(&all)).is_empty());
}

#[test]
fn a_driver_outside_or_a_loop_is_not_an_environment() {
    let outside = Gearbox::new(vec![part("pc", &["elsewhere"], 0.0)]).unwrap_err();
    assert_eq!(outside.code, "environment.driver_missing");
    let looped = Gearbox::new(vec![part("a", &["b"], 0.0), part("b", &["a"], 0.0)]).unwrap_err();
    assert_eq!(looped.code, "environment.cycle");
}

#[test]
fn the_ceiling_is_checked_on_what_parts_may_use() {
    let gearbox = lan();
    let starting = need(gearbox.start(on(&[]), &[]));
    let six = Ceiling::none().with(ResourceKind::Memory, 6144.0);
    let over = admit("Shop", &starting, &Resources::default(), None, &six).unwrap_err();
    assert_eq!(over.code, "environment.over_memory");
    assert_eq!(
        (over.values["need"].as_str(), over.values["limit"].as_str()),
        ("7.7", "6")
    );

    let without_sales = need(gearbox.start(on(&[]), &["sales"]));
    assert!(admit("Shop", &without_sales, &Resources::default(), None, &six).is_ok());
}

#[test]
fn the_computer_only_has_to_hold_what_starts_now() {
    let gearbox = lan();
    let running = need(gearbox.parts().iter().filter(|p| p.id != "sales"));
    let sales = need(gearbox.part("sales"));
    let refused = admit("Shop", &sales, &running, Some(3500.0), &Ceiling::none()).unwrap_err();
    assert_eq!(refused.code, "environment.no_room");
    assert!(admit("Shop", &sales, &running, Some(4710.0), &Ceiling::none()).is_ok());
}
