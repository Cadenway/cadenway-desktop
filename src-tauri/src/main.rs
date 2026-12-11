// A release build is a GUI application on Windows: no console window opens beside it.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    cadenway_desktop_lib::run();
}
