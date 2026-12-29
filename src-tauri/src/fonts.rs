/// Available font family names for the settings font picker.
#[tauri::command]
pub fn list_font_families() -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_core_foundation::{CFArray, CFString};
        use objc2_core_text::CTFontManagerCopyAvailableFontFamilyNames;

        let names = unsafe { CTFontManagerCopyAvailableFontFamilyNames() };
        let strings: &CFArray<CFString> =
            unsafe { &*((&*names as *const CFArray).cast::<CFArray<CFString>>()) };
        let mut families: Vec<String> = Vec::new();
        for item in strings.iter() {
            let name = item.to_string();
            if !name.trim().is_empty() {
                families.push(name);
            }
        }
        families.sort_by_key(|name| name.to_lowercase());
        families.dedup();
        families
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}
