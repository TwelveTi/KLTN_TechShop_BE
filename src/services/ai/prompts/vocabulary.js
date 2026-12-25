// Danh mục và thông số model được phép lọc; agent nào có `search_products` đều cần.

// Render dạng cây kèm số lượng sản phẩm để model biết danh mục cha đã bao danh mục con.
function renderVocabulary({ categories, brands }) {
  const specLine = (category) =>
    category.specs
      .map((spec) => `${spec.key} (${spec.dataType}${spec.unit ? `, ${spec.unit}` : ""})`)
      .join(", ");

  // Danh mục con dùng chung thông số với cha nên không in lại.
  const render = (category, depth, inherited) => {
    const specs = specLine(category);
    const indent = "  ".repeat(depth);
    const showSpecs = specs && specs !== inherited;

    return `${indent}- ${category.slug} — ${category.name} (${category.productCount} sản phẩm)${
      showSpecs ? `\n${indent}    specs: ${specs}` : ""
    }`;
  };

  const roots = categories.filter((category) => !category.parentSlug);
  const categoryLines = roots
    .flatMap((root) => [
      render(root, 0, null),
      ...categories
        .filter((child) => child.parentSlug === root.slug)
        .map((child) => render(child, 1, specLine(root))),
    ])
    .join("\n");

  return [
    "DANH MỤC VÀ THÔNG SỐ CÓ THỂ LỌC (danh mục thụt vào là con của danh mục trên nó):",
    categoryLines,
    "",
    "Tìm ở danh mục cha là ĐÃ BAO GỒM toàn bộ danh mục con của nó. Không cần gọi",
    "tool thêm lần nữa cho từng danh mục con — kết quả đã nằm trong lần tìm trước.",
    "Danh mục con dùng chung bộ thông số với danh mục cha của nó.",
    "",
    `THƯƠNG HIỆU: ${brands.map((brand) => brand.name).join(", ")}`,
  ].join("\n");
}

module.exports = { renderVocabulary };
