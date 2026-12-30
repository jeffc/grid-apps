---
description: Tool options for the CAM mode
---

# Tools

The Tool menu can be accessed from the top-right corner dropdown.

![](/img/CAM/toolsTab.png)

Once selected, the Tool menu provides options to create, copy, edit, and delete tools.  
Additionally, tools can be imported and exported as `.km` files. The file format is binary-encoded and not human-readable, so don't try to edit it with a text editor.

![](/img/CAM/toolMenu.png)

Kiri:Moto currently supports four types of tools:

- End Mills
- Ball Mills
- Taper Mills
- Drills

## Z Home Offset

Each tool has a `z home offset` field that shifts all exported G-code `Z` coordinates for operations using that tool:

- **Sign convention**: Positive values shift exported `Z` **up** (`Z_out = Z + offset`); negative values shift exported `Z` **down** (`Z_out = Z - |offset|`).
- **Units**: Entered in the tool's own units (millimeters when `metric` is checked, inches when unchecked) and automatically converted to the active G20/G21 G-code export units.
- **Default**: `0` for new tools and any existing or imported tool where the field is unset.
